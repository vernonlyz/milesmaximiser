import { useEffect, useMemo, useState } from 'react'
import { ClipboardCheck, FlaskConical, Check, AlertTriangle, Info } from 'lucide-react'
import { useApp } from '../context/AppContext'
import { useAuth } from '../context/AuthContext'
import { supabase } from '../lib/supabase'
import { RewardProgram, CardRewardProgram, CreditReconciliation, CreditCard } from '../lib/types'
import { splitBaseBonus, resolveRates, resolveCaps, applyAllSelectableOverrides, applyCapBoosts, resolveBoost, resolveOverride } from '../lib/recommendations'
import { getPeriodStart, getPeriodEnd, isoDate } from '../lib/utils'
import MilesTabs from '../components/MilesTabs'
import DatePicker from '../components/DatePicker'
import { PageSkeleton } from '../components/Skeleton'
import ErrorState from '../components/ErrorState'

interface TxnRow { id: string; card_id: string | null; category_id: string | null; amount: number; miles_earned: number | null; manual_mpd: number | null; vendor_name: string | null; transaction_date: string }
interface TxnRecon { transaction_id: string; base_reconciled: boolean }

// ── date helpers (local, string-based) ──────────────────────────────────────
const pad = (n: number) => String(n).padStart(2, '0')
const monthKey = (d: string) => d.slice(0, 7)
const firstOf = (mk: string) => `${mk}-01`
function lastDayOf(mk: string) { const [y, m] = mk.split('-').map(Number); return `${mk}-${pad(new Date(y, m, 0).getDate())}` }
function firstOfNext(mk: string) { let [y, m] = mk.split('-').map(Number); m += 1; if (m > 12) { m = 1; y += 1 }; return `${y}-${pad(m)}-01` }
const fmtMonth = (mk: string) => new Date(firstOf(mk)).toLocaleDateString('en-SG', { month: 'short', year: 'numeric' })
const fmtDay = (d: string) => new Date(d).toLocaleDateString('en-SG', { day: 'numeric', month: 'short' })
const fmtDate = (d: string) => new Date(d).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric' })
const fmtNum = (n: number) => Math.round(n).toLocaleString('en-SG')

// Cards whose 1X base reward points are awarded on the amount ROUNDED to the
// nearest dollar (the bonus multiplier floors). HSBC Reward Points credit base
// this way; extend this list as verified. (Maybank XL Rewards floors base to the
// $5 block on aggregate spend like its bonus, so it is NOT in this list.)
const baseRoundsToNearest = (c: CreditCard) => c.bank === 'HSBC'

// Credit date for a deferred (bonus_timing = 'next_calendar_month') bonus lump.
// Default is the 1st of the following month; Maybank XL Rewards credits on the 11th;
// DBS Woman's World and HSBC Revolution on the 15th of the following month.
const deferredCreditDate = (c: CreditCard, cycleStart: string) => {
  const nextMonth = monthKey(firstOfNext(monthKey(cycleStart)))
  if (c.bank === 'DBS' && c.name === "Woman's World Card") return `${nextMonth}-15`
  if (c.bank === 'Maybank' && c.name === 'XL Rewards') return `${nextMonth}-11`
  if (c.bank === 'HSBC' && c.name === 'Revolution') return `${nextMonth}-15`
  return firstOfNext(monthKey(cycleStart))
}

// Human-readable crediting rule for a card's bonus lump (for the per-card explainer).
function bonusCreditText(c: CreditCard): string {
  if (c.no_bonus_split) return 'credited together with the base, on charge'
  if (c.bonus_timing !== 'next_calendar_month') return 'credited with that month’s statement'
  if (c.bank === 'Maybank' && c.name === 'XL Rewards') return 'credited as one lump on the ~11th of the following month'
  if ((c.bank === 'HSBC' && c.name === 'Revolution') || (c.bank === 'DBS' && c.name === "Woman's World Card"))
    return 'credited as one lump on the ~15th of the following month'
  return 'credited as one lump early the following month'
}

// One transaction's expected split, in miles + (optional) program points.
interface Line { txn: TxnRow; catName: string | null; baseMi: number; bonusMi: number; basePt: number | null; bonusPt: number | null }
// A bonus lump as it appears on the statement.
interface BonusLump { key: string; card: CreditCard; kind: string; label: string; cycleMonth: string; categoryId: string | null; categoryName: string | null; creditDate: string; expectedMi: number; expectedPt: number | null; unit: string | null; count: number; capped: boolean; capMi: number | null; capPt: number | null }
interface Block { key: string; card: CreditCard; cycleStart: string; cycleEnd: string; label: string; prog: RewardProgram | null; lines: Line[]; lumps: BonusLump[] }

export default function Reconcile() {
  const { cards, categories, caps, rates, overrides, boosts, statementDays } = useApp()
  const { user } = useAuth()

  const [txns, setTxns] = useState<TxnRow[]>([])
  const [programs, setPrograms] = useState<RewardProgram[]>([])
  const [mapping, setMapping] = useState<CardRewardProgram[]>([])
  const [bonusRecon, setBonusRecon] = useState<CreditReconciliation[]>([])
  const [txnRecon, setTxnRecon] = useState<TxnRecon[]>([])
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  // Per-card "how it's calculated & credited" explainer — tracked by block key.
  const [openHow, setOpenHow] = useState<Set<string>>(new Set())
  const toggleHow = (key: string) => setOpenHow(s => { const n = new Set(s); n.has(key) ? n.delete(key) : n.add(key); return n })
  // "Base by statement cycle" tally panel (read-only; cards with a statement day).
  const [stmtBaseOpen, setStmtBaseOpen] = useState(false)
  // Per-statement drill-down (expand a cycle to its transactions), keyed card:cycleStart.
  const [openStmt, setOpenStmt] = useState<Set<string>>(new Set())
  const toggleStmt = (k: string) => setOpenStmt(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  const [filterBank, setFilterBank] = useState<string>('all')
  const [filterCard, setFilterCard] = useState<string>('all')
  const [filterMonth, setFilterMonth] = useState<string>('all')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [filterStatus, setFilterStatus] = useState<'all' | 'unreconciled' | 'mismatch'>('all')

  async function load() {
    setLoading(true)
    try {
      const [txRes, progRes, mapRes, bonusRes, tprRes] = await Promise.all([
        supabase.from('transactions').select('id, card_id, category_id, amount, miles_earned, manual_mpd, vendor_name, transaction_date'),
        supabase.from('reward_programs').select('*'),
        supabase.from('card_reward_program').select('*'),
        supabase.from('credit_reconciliations').select('*').in('kind', ['bonus', 'bonus_boost']),
        supabase.from('transaction_point_recon').select('transaction_id, base_reconciled'),
      ])
      if (txRes.error || progRes.error || mapRes.error || bonusRes.error || tprRes.error) throw new Error('load failed')
      setLoadError(false)
      setTxns((txRes.data as TxnRow[]) ?? [])
      setPrograms((progRes.data as RewardProgram[]) ?? [])
      setMapping((mapRes.data as CardRewardProgram[]) ?? [])
      setBonusRecon((bonusRes.data as CreditReconciliation[]) ?? [])
      setTxnRecon((tprRes.data as TxnRecon[]) ?? [])
    } catch {
      setLoadError(true)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { if (user) load() }, [user])
  async function refetchBonus() { const { data } = await supabase.from('credit_reconciliations').select('*').in('kind', ['bonus', 'bonus_boost']); setBonusRecon((data as CreditReconciliation[]) ?? []) }
  async function refetchTxnRecon() { const { data } = await supabase.from('transaction_point_recon').select('transaction_id, base_reconciled'); setTxnRecon((data as TxnRecon[]) ?? []) }

  const cardById = useMemo(() => new Map(cards.map(c => [c.id, c])), [cards])
  const catById = useMemo(() => new Map(categories.map(c => [c.id, c])), [categories])
  const progForCard = useMemo(() => {
    const m = new Map<string, RewardProgram>()
    for (const map of mapping) { const p = programs.find(pr => pr.id === map.program_id); if (p) m.set(map.card_id, p) }
    return m
  }, [mapping, programs])

  // Monthly cap that bounds a bonus bucket: the category cap (or combined group
  // pool) for by-category buckets, else a channel/global cap OR the combined group
  // pool. Resolved to the cycle date and lifted to the boosted cap when active
  // (e.g. HSBC Revolution + EGA → S$1,200) — a combined-pool card (bonus_by_category
  // = false, cap_group set) would otherwise find no cap here and reconcile uncapped.
  function capForBucket(card: CreditCard, categoryId: string | null, dateStr: string): number | null {
    const date = new Date(dateStr)
    const rel = applyCapBoosts([card], resolveCaps(caps, date), boosts, date)
      .filter(c => c.card_id === card.id && c.spend_limit != null && c.cap_period === 'monthly'
        && (categoryId
            ? (c.category_id === categoryId || c.cap_group != null)
            : (c.cap_payment_channel != null || c.category_id == null || c.cap_group != null)))
    return rel.length ? Math.min(...rel.map(c => c.spend_limit as number)) : null
  }

  // Bonus categories a card earns (with selectable override + boost applied) → the
  // per-$ bonus rate above base, AND the monthly spend cap bounding that category.
  // Resolving caps through the override matters for selectable cards: the raw cap
  // rows carry the template category, so a chosen non-default category would
  // otherwise find no cap and reconcile uncapped.
  function bonusInfoByCat(card: CreditCard, dateStr: string): Map<string, { baseDelta: number; boostDelta: number; cap: number | null }> {
    const date = new Date(dateStr)
    const applied = applyAllSelectableOverrides(cards, resolveRates(rates, date), resolveCaps(caps, date), overrides, date)
    const boostedCaps = applyCapBoosts([card], applied.caps, boosts, date)
    const capFor = (catId: string): number | null => {
      const rel = boostedCaps.filter(c => c.card_id === card.id && c.spend_limit != null && c.cap_period === 'monthly'
        && (c.category_id === catId || c.cap_group != null))
      return rel.length ? Math.min(...rel.map(c => c.spend_limit as number)) : null
    }
    // baseDelta = standard bonus above base; boostDelta = the POTENTIAL boost extra
    // (from card config, date-independent). Which spend actually gets the boost is
    // decided per transaction by resolveBoost, so mid-cycle toggles split correctly.
    const m = new Map<string, { baseDelta: number; boostDelta: number; cap: number | null }>()
    for (const r of applied.rates) {
      if (r.card_id === card.id && r.category_id != null && r.mpd > card.base_mpd) {
        const boostDelta = card.boost_mpd != null && card.boost_mpd > r.mpd ? card.boost_mpd - r.mpd : 0
        m.set(r.category_id, { baseDelta: r.mpd - card.base_mpd, boostDelta, cap: capFor(r.category_id) })
      }
    }
    return m
  }

  // Build per-(card, cycle) blocks: transaction lines + accumulated bonus lumps.
  const blocks = useMemo<Block[]>(() => {
    const map = new Map<string, Block>()
    for (const t of txns) {
      const card = t.card_id ? cardById.get(t.card_id) : null
      if (!card || card.card_type !== 'miles' || t.miles_earned == null) continue
      const prog = progForCard.get(card.id) ?? null
      // Statement-cycle cards bucket by their statement period; others by calendar month.
      const sDay = statementDays.get(card.id)
      let cycleStart: string, cycleEnd: string, label: string
      if (card.cap_cycle === 'statement' && sDay && sDay > 1) {
        const d = new Date(t.transaction_date + 'T00:00:00')
        cycleStart = isoDate(getPeriodStart('monthly', d, sDay))
        cycleEnd = isoDate(getPeriodEnd('monthly', d, sDay))
        label = `${fmtDay(cycleStart)} – ${fmtDate(cycleEnd)}`
      } else {
        const mk = monthKey(t.transaction_date)
        cycleStart = firstOf(mk); cycleEnd = lastDayOf(mk); label = fmtMonth(mk)
      }
      const bk = `${card.id}:${cycleStart}`
      const blk = map.get(bk) ?? { key: bk, card, cycleStart, cycleEnd, label, prog, lines: [], lumps: [] }
      // Direct-credit cards (e.g. KrisFlyer Visa) have no base/bonus split — the whole
      // earned amount is shown as base.
      const split = card.no_bonus_split
        ? { base: t.miles_earned, bonus: 0 }
        : splitBaseBonus(card.base_mpd, card.earn_increment, t.amount, t.miles_earned)
      let base = split.base
      const bonus = split.bonus
      // Some programs award the 1X base reward points on the amount ROUNDED to the
      // nearest dollar, while the bonus multiplier floors (that's the residual
      // `bonus` above — e.g. HSBC Revolution 9X / 19X w/ EGA, Maybank XL Rewards 9X).
      // For those cards the base component rounds rather than floors; bonus untouched.
      if (!card.no_bonus_split && baseRoundsToNearest(card)) {
        base = Math.round(t.amount) * card.base_mpd
      }
      blk.lines.push({
        txn: t,
        catName: t.category_id ? (catById.get(t.category_id)?.name ?? null) : null,
        baseMi: base, bonusMi: bonus,
        basePt: prog ? base / prog.miles_per_point : null,
        bonusPt: prog ? bonus / prog.miles_per_point : null,
      })
      map.set(bk, blk)
    }

    // Accumulated bonus lumps per block (per category for split cards, else one).
    for (const blk of map.values()) {
      const { card, cycleStart, cycleEnd, prog } = blk
      if (card.no_bonus_split) continue   // direct-credit cards: no bonus lumps
      const deferred = card.bonus_timing === 'next_calendar_month'
      const creditDate = deferred ? deferredCreditDate(card, cycleStart) : cycleEnd
      // Savings-account boost (e.g. UOB Lady's Savings +2 mpd) is credited at the
      // END of the following month, separately from the main statement bonus.
      const boostCreditDate = lastDayOf(monthKey(firstOfNext(monthKey(cycleStart))))
      const block = card.earn_increment || 1
      const pushLump = (categoryId: string | null, miles: number, count: number, capped = false, capMi: number | null = null, kind = 'bonus', label = 'Bonus', creditDateOverride?: string) => blk.lumps.push({
        key: `${card.id}:${kind}:${cycleStart}:${categoryId ?? 'none'}`,
        card, kind, label, cycleMonth: cycleStart, categoryId,
        categoryName: categoryId ? (catById.get(categoryId)?.name ?? null) : null,
        creditDate: creditDateOverride ?? creditDate, expectedMi: miles,
        expectedPt: prog ? miles / prog.miles_per_point : null,
        unit: prog?.unit_label ?? null, count, capped,
        capMi, capPt: prog && capMi != null ? capMi / prog.miles_per_point : null,
      })

      if (card.bonus_rounding === 'aggregate' && card.bonus_by_category) {
        // Exact aggregate: sum ALL eligible-category spend (incl. sub-block charges
        // and cents), cap it at the category cap, floor once to the block, ×per-$ rate.
        const info = bonusInfoByCat(card, cycleEnd)
        // raw = all eligible spend; rawBoost = only spend dated while the boost was
        // active (resolved per transaction), so a mid-cycle toggle splits correctly.
        const cats = new Map<string, { raw: number; rawBoost: number; count: number }>()
        for (const l of blk.lines) {
          const cat = l.txn.category_id
          if (cat && info.has(cat)) {
            // Respect a manual MPD override that drops the transaction to (at or
            // below) base — e.g. logged in the wrong category, so it earns no bonus.
            if (l.txn.manual_mpd != null && l.txn.manual_mpd <= card.base_mpd) continue
            const b = cats.get(cat) ?? { raw: 0, rawBoost: 0, count: 0 }
            b.raw += l.txn.amount; b.count += 1
            if (resolveBoost(boosts, card.id, new Date(l.txn.transaction_date))) b.rawBoost += l.txn.amount
            cats.set(cat, b)
          }
        }
        for (const [cat, b] of cats) {
          const { baseDelta, boostDelta, cap } = info.get(cat)!
          const capBlocks = cap != null ? Math.floor(cap / block) * block : null
          // Standard program bonus — all eligible spend (boost-independent). For
          // boost-capable cards, name it after the card so it reads distinctly
          // from the savings-account boost line below.
          const eligAll = Math.floor((cap != null ? Math.min(b.raw, cap) : b.raw) / block) * block
          pushLump(cat, eligAll * baseDelta, b.count, cap != null && b.raw > cap, capBlocks != null ? capBlocks * baseDelta : null,
            'bonus', card.boost_mpd != null ? card.name : 'Bonus')
          // Boost extra — only spend charged while the boost was active
          if (boostDelta > 0 && b.rawBoost > 0) {
            const eligBoost = Math.floor((cap != null ? Math.min(b.rawBoost, cap) : b.rawBoost) / block) * block
            pushLump(cat, eligBoost * boostDelta, b.count, cap != null && b.rawBoost > cap, capBlocks != null ? capBlocks * boostDelta : null,
              'bonus_boost', `${card.boost_label ?? 'Boost'} · +${boostDelta} mpd`, boostCreditDate)
          }
        }
      } else {
        // per_transaction (default), or aggregate channel/pool cards (approximate):
        // sum per-transaction bonus; for aggregate, floor the summed eligible spend.
        const buckets = new Map<string, { miles: number; count: number; raw: number; delta: number }>()
        for (const l of blk.lines) {
          if (l.bonusMi <= 0) continue
          const key = card.bonus_by_category ? (l.txn.category_id ?? 'none') : 'all'
          const b = buckets.get(key) ?? { miles: 0, count: 0, raw: 0, delta: 0 }
          b.miles += l.bonusMi; b.count += 1; b.raw += l.txn.amount
          const rounded = Math.floor(l.txn.amount / block) * block
          if (rounded > 0) b.delta = Math.max(b.delta, l.bonusMi / rounded)
          buckets.set(key, b)
        }
        for (const [key, b] of buckets) {
          const categoryId = card.bonus_by_category && key !== 'none' && key !== 'all' ? key : null
          const capSpend = capForBucket(card, categoryId, blk.cycleEnd)
          const capMi = capSpend != null && b.delta > 0 ? Math.floor(capSpend / block) * block * b.delta : null  // max bonus miles
          let miles = b.miles
          let capped = false
          if (card.bonus_rounding === 'aggregate') {
            const eligible = capSpend != null ? Math.min(b.raw, capSpend) : b.raw
            miles = Math.floor(eligible / block) * block * b.delta
            capped = capSpend != null && b.raw > capSpend
          } else if (capMi != null && miles > capMi) {
            // per-transaction: clamp the summed stored bonus at the cap ceiling
            miles = capMi; capped = true
          }
          pushLump(categoryId, miles, b.count, capped, capMi)
        }
      }
      blk.lines.sort((a, z) => a.txn.transaction_date.localeCompare(z.txn.transaction_date))
    }

    // Only reconcile cycles that have already started — future-dated recurring
    // transactions would otherwise create blocks many months in advance.
    const todayStr = isoDate(new Date())
    return [...map.values()]
      .filter(b => b.cycleStart <= todayStr)
      .sort((a, z) => z.cycleStart.localeCompare(a.cycleStart) || a.card.name.localeCompare(z.card.name))
  }, [txns, cardById, catById, progForCard, caps, rates, overrides, cards, boosts])

  // Base points re-grouped by STATEMENT cycle (read-only tally), for cards with a
  // statement day. Additive: it reuses the same per-transaction base split as the
  // blocks above but groups by the statement window so each total matches a bill.
  // Nothing here touches the blocks/bonus computation or any card without a stmt day.
  type StmtLine = { id: string; date: string; label: string; amount: number; baseMi: number }
  type StmtCycle = { cs: string; ce: string; baseMi: number; count: number; lines: StmtLine[] }
  const baseByStatement = useMemo(() => {
    const todayStr = isoDate(new Date())
    const perCard = new Map<string, { card: CreditCard; prog: RewardProgram | null; cycles: Map<string, StmtCycle> }>()
    for (const t of txns) {
      const card = t.card_id ? cardById.get(t.card_id) : null
      if (!card || card.card_type !== 'miles' || t.miles_earned == null) continue
      const sDay = statementDays.get(card.id)
      if (!sDay || sDay <= 1) continue
      const d = new Date(t.transaction_date + 'T00:00:00')
      const cs = isoDate(getPeriodStart('monthly', d, sDay))
      if (cs > todayStr) continue
      const ce = isoDate(getPeriodEnd('monthly', d, sDay))
      let base = card.no_bonus_split ? t.miles_earned : splitBaseBonus(card.base_mpd, card.earn_increment, t.amount, t.miles_earned).base
      if (!card.no_bonus_split && baseRoundsToNearest(card)) base = Math.round(t.amount) * card.base_mpd
      const entry = perCard.get(card.id) ?? { card, prog: progForCard.get(card.id) ?? null, cycles: new Map<string, StmtCycle>() }
      const cyc = entry.cycles.get(cs) ?? { cs, ce, baseMi: 0, count: 0, lines: [] }
      cyc.baseMi += base; cyc.count += 1
      cyc.lines.push({ id: t.id, date: t.transaction_date, label: t.vendor_name || (t.category_id ? (catById.get(t.category_id)?.name ?? 'Transaction') : 'Transaction'), amount: t.amount, baseMi: base })
      entry.cycles.set(cs, cyc)
      perCard.set(card.id, entry)
    }
    return [...perCard.values()]
      .map(e => ({
        card: e.card, prog: e.prog,
        cycles: [...e.cycles.values()]
          .map(c => ({ ...c, lines: c.lines.sort((a, z) => a.date.localeCompare(z.date)) }))
          .sort((a, z) => z.cs.localeCompare(a.cs)),
      }))
      .sort((a, z) => a.card.name.localeCompare(z.card.name))
  }, [txns, cardById, catById, progForCard, statementDays])

  const baseDone = new Set(txnRecon.filter(r => r.base_reconciled).map(r => r.transaction_id))
  function bonusReconFor(l: BonusLump) {
    return bonusRecon.find(r => r.card_id === l.card.id && r.kind === l.kind && r.cycle_month === l.cycleMonth && (r.category_id ?? null) === l.categoryId)
  }

  async function toggleBase(txnId: string) {
    const on = baseDone.has(txnId)
    await supabase.from('transaction_point_recon').upsert(
      { transaction_id: txnId, user_id: user!.id, base_reconciled: !on, updated_at: new Date().toISOString() },
      { onConflict: 'transaction_id' }
    )
    await refetchTxnRecon()
  }

  async function saveBonusActual(l: BonusLump, raw: string) {
    const val = raw.trim() === '' ? null : Number(raw)
    // Editing the actual value re-arms mismatch flagging — any prior acceptance
    // applied to the old value.
    const patch: Record<string, number | boolean | null> = l.expectedPt != null ? { actual_points: val } : { actual_miles: val }
    patch.mismatch_resolved = false
    const existing = bonusReconFor(l)
    if (existing) await supabase.from('credit_reconciliations').update(patch).eq('id', existing.id)
    else await supabase.from('credit_reconciliations').insert({ user_id: user!.id, card_id: l.card.id, kind: l.kind, cycle_month: l.cycleMonth, category_id: l.categoryId, ...patch })
    await refetchBonus()
  }
  async function toggleMismatchResolved(l: BonusLump) {
    const existing = bonusReconFor(l)
    if (existing) await supabase.from('credit_reconciliations').update({ mismatch_resolved: !existing.mismatch_resolved }).eq('id', existing.id)
    else await supabase.from('credit_reconciliations').insert({ user_id: user!.id, card_id: l.card.id, kind: l.kind, cycle_month: l.cycleMonth, category_id: l.categoryId, mismatch_resolved: true })
    await refetchBonus()
  }
  async function toggleBonus(l: BonusLump) {
    const existing = bonusReconFor(l)
    if (existing) await supabase.from('credit_reconciliations').update({ reconciled: !existing.reconciled }).eq('id', existing.id)
    else await supabase.from('credit_reconciliations').insert({ user_id: user!.id, card_id: l.card.id, kind: l.kind, cycle_month: l.cycleMonth, category_id: l.categoryId, reconciled: true })
    await refetchBonus()
  }
  const bonusActual = (l: BonusLump) => { const r = bonusReconFor(l); return l.expectedPt != null ? r?.actual_points ?? null : r?.actual_miles ?? null }

  const totalTxns = blocks.reduce((s, b) => s + b.lines.length, 0)
  const baseReconciled = blocks.reduce((s, b) => s + b.lines.filter(l => baseDone.has(l.txn.id)).length, 0)
  const totalBaseMi = blocks.reduce((s, b) => s + b.lines.reduce((ss, l) => ss + l.baseMi, 0), 0)
  const allLumps = blocks.flatMap(b => b.lumps)
  const bonusReconciled = allLumps.filter(l => bonusReconFor(l)?.reconciled).length
  const lumpMismatch = (l: BonusLump) => { const a = bonusActual(l); const e = l.expectedPt ?? l.expectedMi; return a != null && Math.round(a) !== Math.round(e) && !bonusReconFor(l)?.mismatch_resolved }
  const mismatches = allLumps.filter(lumpMismatch).length

  // Filter options + filtered block list
  const bankOptions = Array.from(new Set(blocks.map(b => b.card.bank))).sort()
  const cardOptions = Array.from(new Map(
    blocks.filter(b => filterBank === 'all' || b.card.bank === filterBank)
          .map(b => [b.card.id, `${b.card.bank} ${b.card.name}`])
  )).sort((a, z) => a[1].localeCompare(z[1]))
  const monthOptions = Array.from(new Map(blocks.map(b => [b.cycleStart, b.label]))).sort((a, z) => z[0].localeCompare(a[0]))
  // A custom From/To range (either end optional) overrides the month dropdown and
  // matches any cycle overlapping the window.
  const rangeActive = !!(dateFrom || dateTo)
  const blockUnreconciled = (b: typeof blocks[number]) =>
    b.lines.some(l => !baseDone.has(l.txn.id)) || b.lumps.some(l => !bonusReconFor(l)?.reconciled)
  const visibleBlocks = blocks.filter(b =>
    (filterBank === 'all' || b.card.bank === filterBank) &&
    (filterCard === 'all' || b.card.id === filterCard) &&
    (rangeActive
      ? ((!dateFrom || b.cycleEnd >= dateFrom) && (!dateTo || b.cycleStart <= dateTo))
      : (filterMonth === 'all' || b.cycleStart === filterMonth)) &&
    (filterStatus === 'all'
      || (filterStatus === 'unreconciled' && blockUnreconciled(b))
      || (filterStatus === 'mismatch' && b.lumps.some(lumpMismatch)))
  )
  const filtersActive = filterBank !== 'all' || filterCard !== 'all' || filterMonth !== 'all' || filterStatus !== 'all' || rangeActive

  // Inline: points with the miles equivalent alongside (points-less cards show miles only).
  const unitCol = (pt: number | null, mi: number, unit: string | null) =>
    pt != null
      ? <>{fmtNum(pt)} <span className="text-gray-400">{unit} · {fmtNum(mi)} mi</span></>
      : <>{fmtNum(mi)} <span className="text-gray-400">mi</span></>
  // Stacked for the narrow columns: points on top, miles muted below.
  const unitStack = (pt: number | null, mi: number, unit: string | null) =>
    pt != null
      ? <><div>{fmtNum(pt)} <span className="text-gray-400">{unit}</span></div><div className="text-[10px] text-gray-400 font-normal leading-tight">{fmtNum(mi)} mi</div></>
      : <>{fmtNum(mi)} <span className="text-gray-400">mi</span></>

  return (
    <div className="space-y-5">
      <MilesTabs />

      <div className="flex items-start gap-2">
        <div>
          <h1 className="text-xl font-semibold text-gray-900 flex items-center gap-2">
            <ClipboardCheck size={20} className="text-indigo-600" /> Credit reconciliation
          </h1>
          <p className="text-sm text-gray-500 mt-0.5">
            Base points reconcile per transaction (posted on charge); bonus reconciles as the accumulated statement lump.
          </p>
        </div>
        <span className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2 py-0.5">
          <FlaskConical size={11} /> Experimental
        </span>
      </div>

      {loading ? (
        <PageSkeleton />
      ) : loadError ? (
        <ErrorState onRetry={load} />
      ) : blocks.length === 0 ? (
        <div className="card p-8 text-center space-y-2">
          <ClipboardCheck size={28} className="text-gray-300 mx-auto" />
          <p className="text-sm text-gray-500">No miles transactions to reconcile yet.</p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <span className="text-gray-500">Base: {baseReconciled}/{totalTxns} reconciled · ≈ {fmtNum(totalBaseMi)} mi</span>
            <span className="text-gray-500">Bonus: {bonusReconciled}/{allLumps.length} lumps</span>
            {mismatches > 0 && <span className="text-red-600 inline-flex items-center gap-1"><AlertTriangle size={13} /> {mismatches} bonus mismatch</span>}
          </div>

          {/* Filters */}
          <div className="flex flex-wrap items-center gap-2">
            <select value={filterBank} onChange={e => { setFilterBank(e.target.value); setFilterCard('all') }} className="input text-sm w-auto">
              <option value="all">All banks</option>
              {bankOptions.map(bank => <option key={bank} value={bank}>{bank}</option>)}
            </select>
            <select value={filterCard} onChange={e => setFilterCard(e.target.value)} className="input text-sm w-auto">
              <option value="all">All cards</option>
              {cardOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
            <select value={filterMonth} onChange={e => setFilterMonth(e.target.value)} disabled={rangeActive}
              title={rangeActive ? 'Cleared — a custom date range is active' : undefined}
              className="input text-sm w-auto disabled:opacity-50">
              <option value="all">All months</option>
              {monthOptions.map(([start, lbl]) => <option key={start} value={start}>{lbl}</option>)}
            </select>
            <div className="flex items-center gap-1">
              <DatePicker value={dateFrom} onChange={setDateFrom} placeholder="From" clearable max={dateTo || undefined} />
              <span className="text-gray-400 text-xs">–</span>
              <DatePicker value={dateTo} onChange={setDateTo} placeholder="To" clearable min={dateFrom || undefined} />
            </div>
            <div className="flex rounded-lg border border-gray-200 overflow-hidden text-xs">
              {(['all', 'unreconciled', 'mismatch'] as const).map(s => (
                <button key={s} onClick={() => setFilterStatus(s)}
                  className={`px-2.5 py-1.5 capitalize ${filterStatus === s ? 'bg-indigo-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>
                  {s}
                </button>
              ))}
            </div>
            {filtersActive && (
              <button onClick={() => { setFilterBank('all'); setFilterCard('all'); setFilterMonth('all'); setFilterStatus('all'); setDateFrom(''); setDateTo('') }}
                className="text-xs text-gray-500 hover:text-gray-700 underline">Clear</button>
            )}
          </div>

          {/* Base by statement cycle — read-only tally for cards with a statement day.
              The blocks below group by calendar month; this regroups the SAME base
              points by your statement window so each total matches a bill. */}
          {baseByStatement.length > 0 && (
            <div className="rounded-lg border border-gray-200 bg-gray-50">
              <button onClick={() => setStmtBaseOpen(o => !o)} className="w-full flex items-center gap-2 px-3 py-2 text-left">
                <Info size={14} className="text-indigo-500 shrink-0" />
                <span className="text-sm font-medium text-gray-700">Base by statement cycle</span>
                <span className="text-xs text-gray-500">tally against your bill</span>
                <span className="ml-auto text-gray-400">{stmtBaseOpen ? '▾' : '▸'}</span>
              </button>
              {stmtBaseOpen && (
                <div className="px-3 pb-3 space-y-3">
                  {baseByStatement.map(({ card, prog, cycles }) => (
                    <div key={card.id}>
                      <p className="text-xs font-semibold text-gray-600 mb-1">{card.bank} {card.name}</p>
                      <div className="divide-y divide-gray-100">
                        {cycles.map(cy => {
                          const stmtDate = isoDate(new Date(new Date(cy.ce + 'T00:00:00').getTime() + 86400000))
                          const basePt = prog ? cy.baseMi / prog.miles_per_point : null
                          const k = `${card.id}:${cy.cs}`
                          const open = openStmt.has(k)
                          return (
                            <div key={cy.cs}>
                              <button onClick={() => toggleStmt(k)} className="w-full flex items-center justify-between py-1.5 text-xs text-left">
                                <span className="text-gray-600 flex items-center gap-1 min-w-0">
                                  <span className="text-gray-400 shrink-0">{open ? '▾' : '▸'}</span>
                                  <span className="truncate">{fmtDay(cy.cs)} – {fmtDate(cy.ce)}
                                    <span className="text-gray-400"> · {fmtDate(stmtDate)} statement · {cy.count} txn{cy.count > 1 ? 's' : ''}</span>
                                  </span>
                                </span>
                                <span className="tabular-nums text-gray-800 font-medium shrink-0 ml-2">{unitCol(basePt, cy.baseMi, prog?.unit_label ?? null)}</span>
                              </button>
                              {open && (
                                <div className="ml-2 pl-3 border-l-2 border-gray-100 pb-1.5 space-y-1">
                                  {cy.lines.map(ln => {
                                    const lpt = prog ? ln.baseMi / prog.miles_per_point : null
                                    return (
                                      <div key={ln.id} className="flex items-center justify-between text-[11px] text-gray-500">
                                        <span className="truncate">{fmtDay(ln.date)} · {ln.label} · S${ln.amount.toFixed(2)}</span>
                                        <span className="tabular-nums shrink-0 ml-2">{unitCol(lpt, ln.baseMi, prog?.unit_label ?? null)}</span>
                                      </div>
                                    )
                                  })}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                  <p className="text-[11px] text-gray-400">Base points post per transaction, so each statement's base total is the sum above. Bonus credits separately as a monthly lump (see each card's blocks below).</p>
                </div>
              )}
            </div>
          )}

          {visibleBlocks.length === 0 ? (
            <p className="text-sm text-gray-500 py-6 text-center">No credit events match these filters.</p>
          ) : visibleBlocks.map(blk => (
            <div key={blk.key} className="card p-4 space-y-3">
              <div className="flex items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="font-semibold text-gray-900">{blk.card.bank} {blk.card.name}</h2>
                  {blk.card.selectable_category && (() => {
                    const chosen = resolveOverride(overrides, blk.card.id, new Date(blk.cycleEnd)) ?? []
                    const names = chosen.map(id => catById.get(id)?.name).filter(Boolean)
                    return (
                      <p className="text-[11px] text-gray-400">
                        Bonus categories: {names.length ? names.join(', ') : <span className="text-amber-600">none chosen</span>}
                      </p>
                    )
                  })()}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-xs text-gray-500">{blk.label}</span>
                  <button
                    onClick={() => toggleHow(blk.key)}
                    title="How this card's points are calculated & credited"
                    aria-label="How it's calculated & credited"
                    className="text-gray-300 hover:text-indigo-500 transition-colors"
                  >
                    <Info size={14} />
                  </button>
                </div>
              </div>

              {/* Per-card "how it's calculated & credited" explainer */}
              {openHow.has(blk.key) && (() => {
                const prog = blk.prog
                const mpp = prog?.miles_per_point ?? null
                const unit = prog?.unit_label ?? null
                const base = blk.card.base_mpd
                const fmtR = (n: number) => (+n.toFixed(2)).toString()
                // Earn rate in both units: miles-per-dollar and the points-per-S$1 equivalent.
                const rateBoth = (mpd: number) => mpp ? `${fmtR(mpd / mpp)} ${unit} / S$1 · ${fmtR(mpd)} mpd` : `${fmtR(mpd)} mpd`
                // Bonus = the portion above base, across the card's resolved category rates (+ boost).
                const bonusMpds = resolveRates(rates, new Date(blk.cycleEnd))
                  .filter(r => r.card_id === blk.card.id && r.mpd > base).map(r => r.mpd)
                if (blk.card.boost_mpd && blk.card.boost_mpd > base) bonusMpds.push(blk.card.boost_mpd)
                const loB = bonusMpds.length ? Math.min(...bonusMpds) - base : null
                const hiB = bonusMpds.length ? Math.max(...bonusMpds) - base : null
                const bonusBoth = loB == null ? null
                  : Math.abs((hiB as number) - loB) < 0.001
                    ? rateBoth(loB)
                    : (mpp ? `${fmtR(loB / mpp)}–${fmtR((hiB as number) / mpp)} ${unit} / S$1 · ${fmtR(loB)}–${fmtR(hiB as number)} mpd`
                           : `${fmtR(loB)}–${fmtR(hiB as number)} mpd`)
                return (
                  <div className="rounded-lg border border-gray-100 bg-gray-50 px-3 py-2 text-xs text-gray-600 space-y-1.5 leading-relaxed">
                    <p>
                      <span className="font-semibold text-gray-700">Base</span> — {rateBoth(base)}, earned on every eligible transaction;
                      <span className="font-medium"> posts on charge</span> (1–3 business days). Tick each below as it appears.
                    </p>
                    {bonusBoth && (
                      <p>
                        <span className="font-semibold text-gray-700">Bonus</span> — {bonusBoth} above base on eligible spend,
                        accumulated over this cycle and <span className="font-medium">{bonusCreditText(blk.card)}</span>
                        {blk.lumps.length > 0 && <> — see each bonus row's credited-on date</>}.
                      </p>
                    )}
                    {mpp && <p>1 {unit} = {mpp} miles. Indicative — verify against your statement.</p>}
                  </div>
                )
              })()}

              {/* Per-transaction: base (with tick) + bonus contribution */}
              <div className="divide-y divide-gray-50">
                <div className="flex items-center gap-2 text-[11px] uppercase tracking-wide text-gray-400 pb-1">
                  <span className="flex-1">Transaction</span>
                  <span className="w-20 text-right">Base</span>
                  <span className="w-20 text-right hidden sm:block">Bonus</span>
                  <span className="w-7 text-center">✓</span>
                </div>
                {blk.lines.map(l => (
                  <div key={l.txn.id} className="flex items-center gap-2 py-1.5 text-sm">
                    <div className="flex-1 min-w-0">
                      <p className="text-gray-800 truncate">{l.txn.vendor_name || l.catName || 'Transaction'}</p>
                      <p className="text-xs text-gray-400">
                        {fmtDay(l.txn.transaction_date)}{l.catName ? ` · ${l.catName}` : ''} · S${l.txn.amount.toFixed(2)}
                        {/* Per-txn bonus is a hidden column on mobile — show it inline here instead. */}
                        {l.bonusMi > 0 && (
                          <span className="sm:hidden"> · bonus {unitCol(l.bonusPt, l.bonusMi, blk.prog?.unit_label ?? null)}</span>
                        )}
                      </p>
                    </div>
                    <span className="w-20 text-right text-gray-700">{unitStack(l.basePt, l.baseMi, blk.prog?.unit_label ?? null)}</span>
                    <span className="w-20 text-right text-gray-400 hidden sm:block">{l.bonusMi > 0 ? unitStack(l.bonusPt, l.bonusMi, blk.prog?.unit_label ?? null) : '—'}</span>
                    <button onClick={() => toggleBase(l.txn.id)} title={baseDone.has(l.txn.id) ? 'Base reconciled' : 'Mark base reconciled'}
                      className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 transition-colors ${baseDone.has(l.txn.id) ? 'bg-emerald-500 text-white' : 'bg-gray-100 text-gray-300 hover:text-gray-400'}`}>
                      <Check size={14} />
                    </button>
                  </div>
                ))}
                {(() => {
                  const baseMiTotal = blk.lines.reduce((s, l) => s + l.baseMi, 0)
                  const basePtTotal = blk.prog ? baseMiTotal / blk.prog.miles_per_point : null
                  return (
                    <div className="flex items-center gap-2 pt-1.5 text-sm font-medium">
                      <span className="flex-1 text-gray-500">Base total</span>
                      <span className="w-20 text-right text-gray-800">{unitStack(basePtTotal, baseMiTotal, blk.prog?.unit_label ?? null)}</span>
                      <span className="w-20 hidden sm:block" />
                      <span className="w-7" />
                    </div>
                  )
                })()}
              </div>

              {/* Accumulated bonus lump(s) — as shown on the statement */}
              {blk.lumps.length > 0 && (
                <div className="border-t border-gray-100 pt-3 space-y-2">
                  <p className="text-[11px] uppercase tracking-wide text-gray-400">Accumulated bonus</p>
                  {blk.lumps.map(l => {
                    const r = bonusReconFor(l)
                    const exp = l.expectedPt ?? l.expectedMi
                    const act = bonusActual(l)
                    const rawMismatch = act != null && Math.round(act) !== Math.round(exp)
                    const resolved = !!r?.mismatch_resolved
                    const mismatch = rawMismatch && !resolved
                    const dk = l.key
                    const dv = drafts[dk] ?? (act != null ? String(act) : '')
                    return (
                      <div key={l.key} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 bg-indigo-50/40 rounded-lg px-3 py-2">
                        <div className="min-w-0 basis-full sm:basis-auto sm:flex-1">
                          <p className="text-sm font-medium text-gray-800">
                            {l.label}{l.categoryName ? ` · ${l.categoryName}` : ''}
                          </p>
                          <p className="text-xs text-gray-400">
                            credited {fmtDate(l.creditDate)} · {l.count} txn{l.count > 1 ? 's' : ''}
                            {l.capped && <span className="ml-1 text-amber-600">· cap reached</span>}
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="text-[11px] text-gray-400">Expected</p>
                          <p className="text-sm font-medium text-gray-700">
                            {l.expectedPt != null ? <>{fmtNum(l.expectedPt)} {l.unit} <span className="text-gray-400 font-normal">· {fmtNum(l.expectedMi)} mi</span></> : <>{fmtNum(l.expectedMi)} mi</>}
                          </p>
                          {l.capMi != null && (
                            <p className="text-[11px] text-gray-400">
                              cap {l.capPt != null ? <>{fmtNum(l.capPt)} {l.unit} · {fmtNum(l.capMi)} mi</> : <>{fmtNum(l.capMi)} mi</>}
                            </p>
                          )}
                        </div>
                        <div className="text-right">
                          <label className="text-[11px] text-gray-400 block">Actual {l.unit ?? 'mi'}</label>
                          <input type="number" inputMode="decimal" placeholder="—" value={dv}
                            onChange={e => setDrafts(d => ({ ...d, [dk]: e.target.value }))}
                            onBlur={e => { saveBonusActual(l, e.target.value); setDrafts(d => { const { [dk]: _, ...rest } = d; return rest }) }}
                            className={`input text-sm w-24 text-right ${mismatch ? 'border-red-300 text-red-600' : ''}`} />
                        </div>
                        {rawMismatch && (
                          <button onClick={() => toggleMismatchResolved(l)}
                            title={resolved ? 'Difference accepted — click to flag again' : 'Accept this difference (stop flagging as a mismatch)'}
                            className={`text-[11px] px-2 py-1 rounded-md border transition-colors ${resolved ? 'border-gray-200 text-gray-400 hover:text-gray-600' : 'border-amber-300 text-amber-700 bg-amber-50 hover:bg-amber-100'}`}>
                            {resolved ? 'Accepted · undo' : 'Accept difference'}
                          </button>
                        )}
                        <button onClick={() => toggleBonus(l)} title={r?.reconciled ? 'Bonus reconciled' : 'Mark bonus reconciled'}
                          className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 transition-colors ${r?.reconciled ? 'bg-emerald-500 text-white' : 'bg-gray-100 text-gray-300 hover:text-gray-400'}`}>
                          <Check size={15} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          ))}

          <p className="text-xs text-gray-400">
            Base and bonus points are split from each transaction's earned miles (points via the program rate).
            Bonus timing follows each card's rule — deferred cards show the lump on the next month's credit date; savings-account boosts credit at the end of the following month.
            Rules &amp; rates are indicative — edit them in the library.
          </p>
        </>
      )}
    </div>
  )
}
