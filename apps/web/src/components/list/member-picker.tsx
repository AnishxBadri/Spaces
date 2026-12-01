import { Select } from '../ui/select'

/**
 * A `Filter` facet's picker for one member: `Anyone`, then every member by
 * name with how many rows each would leave. The list reads the members and
 * their counts; the empty value is `Anyone`.
 */

/** One member the picker offers. */
export type MemberOption = {
  readonly id: string
  readonly name: string
  readonly count: number
}

export function MemberPicker({
  label,
  value,
  members,
  onChange,
}: {
  /** The facet's name, for a screen reader: `Added by`. */
  label: string
  value: string | null
  members: ReadonlyArray<MemberOption>
  onChange: (member: string | null) => void
}) {
  return (
    <Select
      aria-label={label}
      value={value ?? ''}
      onChange={(id) => onChange(id === '' ? null : id)}
      items={[
        { value: '', label: 'Anyone' },
        ...members.map((m) => ({
          value: m.id,
          label: m.name,
          render: (
            <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
              <span className="min-w-0 truncate">{m.name}</span>
              <span className="tabular shrink-0 mono text-micro text-graphite">
                {m.count.toLocaleString('en-US')}
              </span>
            </span>
          ),
        })),
      ]}
      width="content"
      placeholder="Anyone"
      className="h-7 w-42 border-hairline text-label"
    />
  )
}
