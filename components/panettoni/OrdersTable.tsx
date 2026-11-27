'use client'

import { Fragment, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Link2, Package, Pencil, Search, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { useAuth } from '@/hooks/useAuth'
import { usePanettoneFlavors, usePanettoneOrders } from '@/hooks/usePanettoni'
import { can } from '@/lib/auth/permissions'
import {
  orderTotal,
  pendingQty,
  shortDate,
  shownFlavors,
  textKey,
  withItemState,
} from '@/lib/panettoni/helpers'
import { currentSeason, type PanettoneItemState, type PanettoneOrder } from '@/lib/panettoni/types'
import { cn } from '@/lib/utils'
import { BACK_TO_TODO_HINT, ITEM_STATE_LABEL, StateChooser, itemChoices, type StateChoice } from './StateChooser'
import { NewOrderDialog } from './NewOrderDialog'
import { STATUS_STYLE, alpha } from './status'

const TAP_DELAY = 300 // ms: a single tap on a number waits this long to rule out a double tap
const LONG_PRESS = 420 // ms
const UNDO_TIMEOUT = 4500 // ms

type CellKey = `${string}:${string}` // orderId:flavorId

// One cell per flavor: same palette as the production view (green = consegnato).
const CELL_STYLE: Record<PanettoneItemState, { bg: string; text: string; title: string }> = {
  todo: { bg: '', text: '', title: 'Da fare · tocca per cambiare' },
  stock: { bg: 'bg-amber-100', text: 'text-amber-800', title: 'In magazzino · tocca per cambiare' },
  delivered: { bg: 'bg-emerald-100', text: 'text-emerald-700', title: 'Consegnato · tocca per cambiare' },
}

/** Options offered for one flavor, from its current state. */
const cellChoices = (order: PanettoneOrder, flavorId: string, current: PanettoneItemState) =>
  itemChoices(current, withItemState(order, flavorId, 'delivered').status === 'done')

/** Options offered for the whole row (tap on the customer). */
function rowChoices(order: PanettoneOrder): StateChoice[] {
  const all = (state: PanettoneItemState) => order.items.length > 0 && order.items.every((i) => i.state === state)
  const choices: StateChoice[] = []
  if (!all('stock')) choices.push({ state: 'stock', label: 'Tutto in magazzino' })
  choices.push({ state: 'delivered', label: 'Tutto consegnato', hint: "L'ordine va in archivio" })
  if (!all('todo')) {
    // Only stock (no delivered) → it's taking them out of the stock.
    const onlyStock = order.items.every((i) => i.state !== 'delivered')
    choices.push({
      state: 'todo',
      label: onlyStock ? 'Togli tutto dal magazzino' : 'Rimetti tutto da fare',
      hint: BACK_TO_TODO_HINT,
    })
  }
  return choices
}

export function OrdersTable() {
  const season = currentSeason()
  const { user } = useAuth()
  const canEdit = can(user, 'orders:edit')
  const canToggle = can(user, 'orders:toggle')
  const { flavors, isLoading: flavorsLoading, error: flavorsError } = usePanettoneFlavors()
  const {
    orders,
    isLoading: ordersLoading,
    error: ordersError,
    setStatus,
    setItemState,
    setItemQty,
    deleteOrder,
  } = usePanettoneOrders(season)
  const isLoading = flavorsLoading || ordersLoading
  const loadError = flavorsError || ordersError

  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<CellKey | null>(null)
  const [editValue, setEditValue] = useState('')
  const [undo, setUndo] = useState<{ name: string; run: () => void } | null>(null)
  // Tap on a number (flavorId) or on the customer (whole row, flavorId null): ask what happened.
  const [choosing, setChoosing] = useState<{ orderId: string; flavorId: string | null } | null>(null)
  // Rows opened with the arrow: phone, deposit and notes below the row.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const toggleExpanded = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  // Expanded row → "Modifica" (same dialog as Nuovo ordine) / "Elimina" (asks first).
  // The order is kept while the dialog closes, so its content doesn't flash.
  const [editOrder, setEditOrder] = useState<PanettoneOrder | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const [deleting, setDeleting] = useState<PanettoneOrder | null>(null)
  const confirmDelete = () => {
    const o = deleting
    if (!o) return
    setDeleting(null)
    deleteOrder(o.id)
      .then(() => toast.success(`Ordine di ${o.customerName} eliminato`))
      .catch(() => toast.error("Errore durante l'eliminazione"))
  }

  // Gesture bookkeeping (refs: must not re-render, and timers read the latest values).
  const ordersRef = useRef(orders)
  ordersRef.current = orders
  const editingRef = useRef(editing)
  editingRef.current = editing
  const tapTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const pressTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const undoTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const lastCell = useRef<{ key: CellKey; at: number } | null>(null)
  const swallowCellClick = useRef(false) // set by a long press: its click must not toggle
  const editorClosedAt = useRef(0)

  // Width of the visible table area: full-width rows (details, empty state) get it
  // explicitly so they never push the table wider than the screen.
  const hasTable = shownFlavors(flavors, orders).length > 0 // the scroll container is mounted
  const scrollRef = useRef<HTMLDivElement>(null)
  const [viewWidth, setViewWidth] = useState<number>()
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const update = () => setViewWidth(el.clientWidth)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasTable])

  useEffect(
    () => () => {
      clearTimeout(tapTimer.current)
      clearTimeout(pressTimer.current)
      clearTimeout(undoTimer.current)
    },
    [],
  )

  const visibleFlavors = shownFlavors(flavors, orders)
  const active = orders.filter((o) => o.status !== 'done')
  // Rows shown: the search filters by customer name (case/accent-insensitive); totals stay global.
  const query = textKey(search)
  const shown = query ? active.filter((o) => textKey(o.customerName).includes(query)) : active
  const failed = () => toast.error('Errore durante il salvataggio')

  // "<name> consegnato, spostato in archivio · Annulla"
  const showArchived = (name: string, run: () => void) => {
    clearTimeout(undoTimer.current)
    setUndo({ name, run })
    undoTimer.current = setTimeout(() => setUndo(null), UNDO_TIMEOUT)
  }
  const undoArchive = () => {
    undo?.run()
    clearTimeout(undoTimer.current)
    setUndo(null)
  }

  // A closing tap on the editor's surroundings must not trigger anything else.
  const justClosedEditor = () => !!editingRef.current || Date.now() - editorClosedAt.current < TAP_DELAY

  // ---- Row (tap on the customer / delivery / total): choose for the whole row ----
  const onRowClick = (id: string) => {
    if (!canToggle || justClosedEditor()) return
    setChoosing({ orderId: id, flavorId: null })
  }

  // ---- Cell (tap on a number): choose for that flavor ----
  const askCell = (orderId: string, flavorId: string) => setChoosing({ orderId, flavorId })

  const applyChoice = (state: PanettoneItemState) => {
    const target = choosing
    setChoosing(null)
    const order = target && ordersRef.current.find((o) => o.id === target.orderId)
    if (!target || !order) return

    if (target.flavorId) {
      const flavorId = target.flavorId
      const prev = order.items.find((i) => i.flavorId === flavorId)?.state
      if (!prev || prev === state) return
      setItemState(order.id, flavorId, state).catch(failed)
      if (withItemState(order, flavorId, state).status === 'done') {
        showArchived(order.customerName, () => setItemState(order.id, flavorId, prev).catch(failed))
      }
      return
    }

    // Whole row. Undo restores each cell as it was (cells may have been mixed).
    const status = state === 'delivered' ? 'done' : state
    const before = order.items.map((i) => ({ flavorId: i.flavorId, state: i.state }))
    setStatus(order.id, status).catch(failed)
    if (status === 'done') {
      showArchived(order.customerName, () =>
        before.forEach((i) => setItemState(order.id, i.flavorId, i.state).catch(failed)),
      )
    }
  }

  const openEditor = (key: CellKey, current: number | undefined) => {
    clearTimeout(tapTimer.current) // a pending single tap must not toggle
    lastCell.current = null
    setEditing(key)
    setEditValue(current ? String(current) : '')
  }

  const onCellClick = (e: React.MouseEvent, key: CellKey, qty: number | undefined) => {
    e.stopPropagation() // numbers never change the whole row
    if (swallowCellClick.current) {
      swallowCellClick.current = false
      return
    }
    if (justClosedEditor()) return
    const now = Date.now()
    if (canEdit && lastCell.current?.key === key && now - lastCell.current.at < TAP_DELAY) {
      openEditor(key, qty) // double tap
      return
    }
    lastCell.current = { key, at: now }
    if (!qty || !canToggle) return // empty cell: only the edit gestures apply
    const [orderId, flavorId] = key.split(':')
    clearTimeout(tapTimer.current)
    // Without edit rights there is no double tap to wait for.
    if (canEdit) tapTimer.current = setTimeout(() => askCell(orderId, flavorId), TAP_DELAY)
    else askCell(orderId, flavorId)
  }

  const onCellPointerDown = (key: CellKey, qty: number | undefined) => {
    swallowCellClick.current = false // new gesture
    clearTimeout(pressTimer.current)
    if (!canEdit) return
    pressTimer.current = setTimeout(() => {
      swallowCellClick.current = true
      openEditor(key, qty)
    }, LONG_PRESS)
  }
  const cancelPress = () => clearTimeout(pressTimer.current)

  const commitEdit = () => {
    const key = editingRef.current
    if (!key) return
    editingRef.current = null // Enter + the following blur must commit once
    editorClosedAt.current = Date.now()
    swallowCellClick.current = false // the opening gesture's click (if any) is long gone
    setEditing(null)
    const [orderId, flavorId] = key.split(':')
    const n = parseInt(editValue, 10)
    const qty = Number.isFinite(n) && n > 0 ? n : 0
    const order = ordersRef.current.find((o) => o.id === orderId)
    const current = order?.items.find((i) => i.flavorId === flavorId)?.qty ?? 0
    if (!order || qty === current) return
    setItemQty(orderId, flavorId, qty).catch(failed)
    // Removing the only flavor still to deliver completes the order.
    const rest = order.items.filter((i) => i.flavorId !== flavorId)
    if (qty === 0 && rest.length > 0 && rest.every((i) => i.state === 'delivered')) {
      showArchived(order.customerName, () => setItemQty(orderId, flavorId, current).catch(failed))
    }
  }

  // Footer: pieces still to make (cells in stock or delivered are excluded).
  const totals = new Map<string, number>()
  for (const o of active)
    for (const i of o.items) if (i.state === 'todo') totals.set(i.flavorId, (totals.get(i.flavorId) ?? 0) + i.qty)
  const grandTotal = [...totals.values()].reduce((a, b) => a + b, 0)

  const colCount = 3 + visibleFlavors.length // for the full-width empty row

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-x-4 gap-y-1.5 flex-wrap">
        <div className="flex items-center gap-x-3 gap-y-1 flex-wrap text-xs text-slate-600">
          <Legend swatch="bg-white border-slate-300">Da fare</Legend>
          <Legend swatch="bg-amber-100 border-amber-500">In magazzino</Legend>
          <Legend swatch="bg-emerald-100 border-emerald-500">Consegnato</Legend>
          <span className="text-slate-400">· tutto consegnato → archivio</span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full bg-rose-600" />
            telefono, acconto o note
          </span>
        </div>
        <span className="text-xs text-slate-400">
          {canEdit
            ? 'Tocca un numero per segnarlo in magazzino o consegnato · doppio tocco (o tieni premuto) per modificarlo · tocca il nome per tutta la riga'
            : 'Tocca un numero per segnarlo in magazzino o consegnato · tocca il nome per tutta la riga · le quantità le modifica solo il titolare'}
        </span>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Cerca cliente…"
          aria-label="Cerca cliente"
          className="h-11 w-full rounded-xl border border-slate-200 bg-white pl-9 pr-10 text-sm text-slate-900 outline-none focus:border-slate-400 [&::-webkit-search-cancel-button]:hidden"
        />
        {search && (
          <button
            type="button"
            onClick={() => setSearch('')}
            aria-label="Cancella ricerca"
            className="absolute right-1 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 hover:text-slate-900"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {loadError && (
        <div className="rounded-xl bg-red-50 ring-1 ring-red-200 px-4 py-3 text-[13px] text-red-800">
          <strong>Impossibile caricare gli ordini dei panettoni.</strong> Controlla la connessione e ricarica la pagina; se il
          problema resta, il database potrebbe non essere aggiornato per la sezione Panettoni.
        </div>
      )}

      {visibleFlavors.length === 0 ? (
        // No flavor columns yet (loading or failed): a table without them would collapse.
        <div className="flex h-40 items-center justify-center rounded-xl bg-white ring-1 ring-slate-200 text-[13px] text-slate-400">
          {isLoading ? 'Caricamento…' : 'Dati non disponibili.'}
        </div>
      ) : (
        <div ref={scrollRef} className="overflow-auto max-h-[calc(100dvh-316px)] rounded-xl bg-white ring-1 ring-slate-300 shadow-sm">
          <table className="w-full border-separate border-spacing-0 text-sm">
            <colgroup>
              <col className="w-[150px] sm:w-[220px]" />
              <col className="w-[118px]" />
              {visibleFlavors.map((f) => (
                <col key={f.id} />
              ))}
              <col className="w-16" />
            </colgroup>

            <thead>
              <tr>
                <th
                  rowSpan={2}
                  className="sticky left-0 top-0 z-40 bg-slate-100 px-3 align-bottom pb-2.5 text-left text-xs font-semibold text-slate-600 border-b border-r border-slate-300"
                >
                  Cliente
                </th>
                <th
                  rowSpan={2}
                  className="sticky top-0 z-30 bg-slate-100 px-3 align-bottom pb-2.5 text-left text-xs font-semibold text-slate-600 border-b border-slate-300 border-r-2 border-r-slate-400"
                >
                  Consegna
                </th>
                <th
                  colSpan={visibleFlavors.length}
                  className="sticky top-0 z-30 h-[34px] bg-amber-100 text-amber-800 px-2 text-center text-[11px] font-semibold uppercase tracking-[.06em] border-b border-slate-300 border-r-2 border-r-slate-400"
                >
                  Gusti
                </th>
                <th
                  rowSpan={2}
                  className="sticky top-0 z-30 bg-slate-100 px-2 align-bottom pb-2.5 text-center text-xs font-semibold text-slate-600 border-b border-slate-300"
                >
                  Tot
                </th>
              </tr>
              <tr>
                {visibleFlavors.map((f, i) => (
                    <th
                      key={f.id}
                      title={f.active ? f.name : `${f.name} (nascosto: non si può più ordinare)`}
                      className={cn(
                        'sticky top-[34px] z-30 h-28 min-w-11 p-0 align-bottom border-b border-slate-300',
                        i === visibleFlavors.length - 1 ? 'border-r-2 border-r-slate-400' : 'border-r border-r-slate-200',
                      )}
                      // Opaque tint (tint over white): rows scrolling under the sticky header must not show through.
                      style={{
                        backgroundColor: '#ffffff',
                        backgroundImage: `linear-gradient(${alpha(f.color, 0.08)}, ${alpha(f.color, 0.08)})`,
                        color: f.color,
                      }}
                    >
                      <div className="flex h-28 items-end justify-center pb-2.5">
                        <span
                        className={cn(
                          '[writing-mode:vertical-rl] rotate-180 text-[11px] font-semibold leading-none whitespace-nowrap',
                          !f.active && 'italic opacity-60',
                        )}
                      >
                          {f.name}
                        </span>
                      </div>
                    </th>
                ))}
              </tr>
            </thead>

            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={colCount} className="p-0 border-b border-slate-200">
                    {/* Sticky so the message stays in view when the table is wider than the screen. */}
                    <div style={{ width: viewWidth }} className="sticky left-0 flex h-32 items-center justify-center px-4 text-center text-[13px] text-slate-400">
                      {ordersLoading
                        ? 'Caricamento…'
                        : search && active.length > 0
                          ? `Nessun cliente trovato per “${search}”.`
                          : canEdit
                          ? 'Nessun ordine da consegnare. Usa “Aggiungi cliente” per inserirne uno.'
                          : 'Nessun ordine da consegnare.'}
                    </div>
                  </td>
                </tr>
              )}
              {shown.map((o) => {
                const st = STATUS_STYLE[o.status]
                const cell = cn(st.row, 'h-12 border-b', st.line)
                const itemOf = new Map(o.items.map((i) => [i.flavorId, i]))
                const deliveredQty = orderTotal(o) - pendingQty(o)
                const open = expanded.has(o.id)
                return (
                  <Fragment key={o.id}>
                    <tr
                      // Reached only from customer / delivery / total cells: numbers stop propagation.
                      onClick={() => onRowClick(o.id)}
                      title={canToggle ? 'Tocca il nome per cambiare lo stato di tutta la riga' : undefined}
                      className={cn('select-none [-webkit-touch-callout:none]', canToggle && 'cursor-pointer')}
                    >
                      <td className={cn(cell, 'sticky left-0 z-20 pl-3 pr-1 border-r border-r-slate-300')}>
                        <div className="flex items-center gap-1">
                          <div className="flex min-w-0 flex-1 items-center gap-2.5 max-w-[124px] sm:max-w-[196px]">
                            <span className={cn('shrink-0 h-2.5 w-2.5 rounded-full ring-2 ring-white', st.dot)} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1 font-semibold text-slate-900 leading-tight">
                                <span className="truncate">{o.customerName}</span>
                                {o.customerId && (
                                  <Link2
                                    className="h-3.5 w-3.5 shrink-0 text-indigo-500"
                                    aria-label="Collegato al gestionale"
                                  />
                                )}
                              </div>
                              <div className="text-[11px] leading-tight text-slate-500 truncate">{o.phone ?? '—'}</div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation() // the arrow only opens the details, never the chooser
                              toggleExpanded(o.id)
                            }}
                            aria-expanded={open}
                            aria-label={
                              open
                                ? 'Nascondi dettagli'
                                : hasDetails(o)
                                  ? 'Mostra telefono, acconto e note (compilati)'
                                  : 'Mostra telefono, acconto e note'
                            }
                            title={open ? 'Nascondi dettagli' : 'Telefono, acconto e note'}
                            className="relative ml-auto inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-700 hover:bg-black/5"
                          >
                            <ChevronDown
                              className={cn('h-6 w-6 transition-transform', open && 'rotate-180')}
                              strokeWidth={2.5}
                            />
                            {/* Red dot: telefono, acconto or note filled in. */}
                            {hasDetails(o) && (
                              <span
                                aria-hidden
                                className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full bg-rose-600 ring-2 ring-white"
                              />
                            )}
                          </button>
                        </div>
                      </td>
                      <td className={cn(cell, 'px-3 whitespace-nowrap border-r-2 border-r-slate-400')}>
                        <div className="flex items-center gap-1.5">
                          <span
                            className={cn(
                              'inline-flex h-[18px] w-12 shrink-0 items-center justify-center rounded-full text-[10px] font-bold uppercase leading-none tracking-[.03em]',
                              o.deliveryKind === 'preciso' ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-600',
                            )}
                          >
                            {o.deliveryKind === 'preciso' ? 'il' : 'entro'}
                          </span>
                          <span className="text-[13px] font-semibold leading-[18px] text-slate-900 tabular-nums">
                            {shortDate(o.deliveryDate)}
                          </span>
                        </div>
                        <div className="mt-0.5 pl-[54px] text-[11px] leading-tight text-slate-500 truncate">{o.pickupTime ?? '—'}</div>
                      </td>
                      {visibleFlavors.map((f, i) => {
                        const key: CellKey = `${o.id}:${f.id}`
                        const item = itemOf.get(f.id)
                        const v = item?.qty
                        const state = item?.state ?? 'todo'
                        return (
                          <td
                            key={f.id}
                            className={cn(
                              cell,
                              'p-0 text-center',
                              v && CELL_STYLE[state].bg,
                              i === visibleFlavors.length - 1 ? 'border-r-2 border-r-slate-400' : cn('border-r', st.line),
                            )}
                          >
                            {editing === key ? (
                              <input
                                type="number"
                                inputMode="numeric"
                                min={0}
                                autoFocus
                                value={editValue}
                                onChange={(e) => setEditValue(e.target.value)}
                                onBlur={commitEdit}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === 'Escape') commitEdit()
                                }}
                                onClick={(e) => e.stopPropagation()}
                                onFocus={(e) => e.target.select()}
                                className="w-11 h-8 text-center text-sm font-semibold border-2 border-blue-600 rounded-md bg-blue-50 text-slate-900 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
                              />
                            ) : (
                              <div
                                onClick={(e) => onCellClick(e, key, v)}
                                onPointerDown={() => onCellPointerDown(key, v)}
                                onPointerUp={cancelPress}
                                onPointerLeave={cancelPress}
                                onPointerCancel={cancelPress}
                                onContextMenu={(e) => canEdit && e.preventDefault()}
                                title={v ? CELL_STYLE[state].title : undefined}
                                className={cn(
                                  'relative flex items-center justify-center h-12 text-sm font-semibold tabular-nums',
                                  (v && canToggle) || canEdit ? 'cursor-pointer' : 'cursor-default',
                                  v && CELL_STYLE[state].text,
                                )}
                                style={v && state === 'todo' ? { color: f.color } : undefined}
                              >
                                {v || ''}
                                {v && state === 'stock' && (
                                  <Package className="absolute top-1 right-1 h-3 w-3 text-amber-600" strokeWidth={2.5} />
                                )}
                                {v && state === 'delivered' && (
                                  <Check className="absolute top-1 right-1 h-3 w-3 text-emerald-600" strokeWidth={3} />
                                )}
                              </div>
                            )}
                          </td>
                        )
                      })}
                      <td className={cn(cell, 'px-2 text-center tabular-nums')}>
                        <div className="text-sm font-bold leading-tight text-slate-900">{orderTotal(o)}</div>
                        {deliveredQty > 0 && (
                          <div className="text-[10px] font-semibold leading-tight text-emerald-700">{deliveredQty} cons.</div>
                        )}
                      </td>
                    </tr>
                    {open && (
                      <tr>
                        <td colSpan={colCount} className="p-0 bg-slate-50 border-b border-slate-200">
                          {/* Sticky: stays in view when the table is scrolled sideways (phone). */}
                          <div style={{ width: viewWidth }} className="sticky left-0 grid grid-cols-2 gap-x-8 gap-y-2 px-4 py-3 text-sm sm:grid-cols-[auto_auto_minmax(0,1fr)]">
                            <OrderDetail label="Telefono">
                              {o.phone ? (
                                <a href={`tel:${o.phone.replace(/\s+/g, '')}`} className="text-slate-900 underline underline-offset-2">
                                  {o.phone}
                                </a>
                              ) : (
                                '—'
                              )}
                            </OrderDetail>
                            <OrderDetail label="Acconto">{o.deposit != null ? EURO.format(o.deposit) : '—'}</OrderDetail>
                            <OrderDetail label="Note" className="col-span-2 sm:col-span-1">
                              <span className="whitespace-pre-wrap break-words">{o.notes || '—'}</span>
                            </OrderDetail>
                            {canEdit && (
                              <div className="col-span-2 flex flex-wrap gap-2 pt-1 sm:col-span-3">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditOrder(o)
                                    setEditOpen(true)
                                  }}
                                  className="inline-flex h-10 items-center gap-2 rounded-[10px] border border-slate-200 bg-white px-3.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-100"
                                >
                                  <Pencil className="h-4 w-4" />
                                  Modifica
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeleting(o)}
                                  className="inline-flex h-10 items-center gap-2 rounded-[10px] border border-rose-200 bg-white px-3.5 text-[13px] font-semibold text-rose-700 hover:bg-rose-50"
                                >
                                  <Trash2 className="h-4 w-4" />
                                  Elimina
                                </button>
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>

            <tfoot>
              <tr>
                <td
                  colSpan={2}
                  className="sticky left-0 bottom-0 z-30 h-11 bg-slate-100 px-3 text-xs font-semibold text-slate-600 border-t border-slate-300 border-r-2 border-r-slate-400"
                >
                  Da fare (pz)
                </td>
                {visibleFlavors.map((f, i) => {
                  const t = totals.get(f.id) ?? 0
                  return (
                    <td
                      key={f.id}
                      className={cn(
                        'sticky bottom-0 z-20 h-11 bg-slate-100 px-1 text-center text-xs font-bold tabular-nums border-t border-slate-300',
                        i === visibleFlavors.length - 1 ? 'border-r-2 border-r-slate-400' : 'border-r border-r-slate-200',
                        !t && 'text-slate-300',
                      )}
                      style={t ? { color: f.color } : undefined}
                    >
                      {t}
                    </td>
                  )
                })}
                <td className="sticky bottom-0 z-20 h-11 bg-slate-900 text-white px-2 text-center text-[13px] font-bold tabular-nums border-t border-slate-900">
                  {grandTotal}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {(() => {
        const order = choosing && orders.find((o) => o.id === choosing.orderId)
        if (!choosing || !order) return null
        const item = choosing.flavorId ? order.items.find((i) => i.flavorId === choosing.flavorId) : undefined
        const flavor = item && flavors.find((f) => f.id === item.flavorId)
        return (
          <StateChooser
            open
            title={item ? `${order.customerName} · ${flavor?.name ?? 'Gusto'}` : order.customerName}
            subtitle={
              item
                ? `${item.qty} pz · ora: ${ITEM_STATE_LABEL[item.state]}`
                : `Tutta la riga · ${orderTotal(order)} pz`
            }
            choices={item ? cellChoices(order, item.flavorId, item.state) : rowChoices(order)}
            onChoose={applyChoice}
            onClose={() => setChoosing(null)}
          />
        )
      })()}

      <NewOrderDialog open={editOpen} onOpenChange={setEditOpen} season={season} order={editOrder} />

      <AlertDialog open={!!deleting} onOpenChange={(next) => !next && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Eliminare l&apos;ordine di {deleting?.customerName}?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting ? `${orderTotal(deleting)} panettoni · ` : ''}L&apos;ordine viene cancellato del tutto e non si
              può annullare.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-xl">Annulla</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete} className="rounded-xl bg-red-600 hover:bg-red-700">
              Elimina
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {undo && (
        <div
          role="status"
          className="fixed left-1/2 bottom-6 -translate-x-1/2 z-[90] flex items-center gap-4 px-4 py-3 rounded-xl bg-slate-900 text-white text-sm shadow-[0_10px_30px_rgba(0,0,0,0.25)] max-w-[calc(100vw-32px)]"
        >
          <span className="h-2.5 w-2.5 rounded-full bg-green-500 shrink-0" />
          <span>
            <strong>{undo.name}</strong> consegnato, spostato in archivio
          </span>
          <button type="button" onClick={undoArchive} className="text-amber-400 text-sm font-bold p-1">
            Annulla
          </button>
        </div>
      )}
    </div>
  )
}

/** Something to see under the arrow: telefono, acconto or note filled in. */
const hasDetails = (o: PanettoneOrder) => !!o.phone?.trim() || o.deposit != null || !!o.notes?.trim()

const EURO = new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' })

function OrderDetail({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn('min-w-0', className)}>
      <div className="text-[10px] font-bold uppercase tracking-[.05em] text-slate-400">{label}</div>
      <div className="font-medium text-slate-900">{children}</div>
    </div>
  )
}

function Legend({ swatch, children }: { swatch: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={cn('h-3.5 w-3.5 rounded border', swatch)} />
      {children}
    </span>
  )
}
