import { Segmented } from '#/components/ui/segmented'
import { TabDivider } from '#/components/ui/tabs'
import { WHOSE, WHOSE_LABEL } from '#/lib/list/whose'
import type { Whose } from '#/lib/list/whose'

/**
 * `Mine · Everyone` after a divider, for a folder bar's trail. A page whose
 * workspace has one member passes no `whose` and draws nothing.
 */
export function WhoseControl({
  whose,
  onChange,
  label,
}: {
  whose: Whose | null
  onChange: (whose: Whose) => void
  /** The group's name for a screen reader: `Whose meetings`. */
  label: string
}) {
  if (whose === null) return null
  return (
    <>
      <TabDivider />
      <Segmented
        label={label}
        value={whose}
        options={WHOSE.map((w) => ({ id: w, label: WHOSE_LABEL[w] }))}
        onChange={onChange}
        className="shrink-0"
      />
    </>
  )
}
