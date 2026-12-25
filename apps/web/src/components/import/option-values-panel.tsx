import { useMemo } from 'react'
import { Select } from '#/components/ui/select'
import type { SelectItem } from '#/components/ui/select'
import type { OptionValuesView } from '#/lib/import/mapping'
import { LabelPanel, LabelPanelLead, LabelPanelRow } from './space-labels-panel'

/**
 * The value panel under the mapping grid, one per select, status or
 * multi-select column holding values no option spells: each value with its
 * row count, most rows first, and for each a picker of the attribute's
 * options or Leave empty. A value with no pick stays unread, as it would
 * with no panel. Drawn in the Spaces label panel's frame and rows.
 */

/** The picker's row for a value left empty; no option id has a space in it. */
const EMPTY = ' empty'

export function OptionValuesPanel({
  columnName,
  attributeName,
  view,
  disabled,
  onPick,
}: {
  columnName: string
  attributeName: string
  view: OptionValuesView
  disabled: boolean
  onPick: (value: string, optionId: string | null) => void
}) {
  const items = useMemo(
    (): Array<SelectItem<string>> => [
      { value: EMPTY, label: 'Leave empty' },
      ...view.options.map((o) => ({ value: o.id, label: o.label })),
    ],
    [view.options],
  )
  const mapped = view.values.filter((v) => v.picked).length
  return (
    <LabelPanel
      name={`Values in ${columnName}`}
      kind={attributeName}
      columnName={columnName}
      sentence="each value takes the option it is given"
      mapped={mapped}
      total={view.values.length}
      data={{ 'data-option-values': '' }}
      listData={{ 'data-option-values-list': '' }}
    >
      {view.values.map((v) => (
        <LabelPanelRow key={v.key} data={{ 'data-option-value': v.key }}>
          <LabelPanelLead label={v.label} rows={v.rows} />
          <Select
            aria-label={`Option for ${v.label}`}
            width="content"
            inset
            className="w-72 shrink-0"
            value={v.picked ? (v.optionId ?? EMPTY) : ''}
            placeholder="Pick an option"
            items={items}
            searchPlaceholder="Search options…"
            disabled={disabled}
            onChange={(next) => onPick(v.label, next === EMPTY ? null : next)}
          />
        </LabelPanelRow>
      ))}
    </LabelPanel>
  )
}
