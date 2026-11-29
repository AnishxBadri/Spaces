import type { ComponentProps } from 'react'
import { cn } from '#/lib/utils'

/**
 * A task's box, wherever a task is a row. Two sizes: 20, standing proud on a
 * 2px ink offset, for a task due now; 14 for every other. Three looks: at
 * rest on paper; pressed, pine with the pixel check, pushed in onto where
 * its offset was; done, ink with the check in paper. A `<button
 * role="checkbox">`, as `Checkbox` is, since every press writes at once.
 * The general 14px `Checkbox` stays the control for everything that is not
 * a task.
 */

export type TaskBoxLook = 'rest' | 'pressed' | 'done'
export type TaskBoxSize = 20 | 14

/**
 * The pixel check, drawn once: 14 by 10 in the large box, 10 by 8 in the
 * small, in 2px cells so it stays crisp at 1x.
 */
export function PixelCheck({
  size,
  className,
}: {
  size: TaskBoxSize
  className?: string | undefined
}) {
  return size === 20 ? (
    <svg
      aria-hidden
      viewBox="0 0 14 10"
      shapeRendering="crispEdges"
      className={cn('h-2.5 w-3.5 shrink-0 fill-current', className)}
    >
      <path d="M0 4h2v2H0zM2 6h2v2H2zM4 8h2v2H4zM6 6h2v2H6zM8 4h2v2H8zM10 2h2v2h-2zM12 0h2v2h-2z" />
    </svg>
  ) : (
    <svg
      aria-hidden
      viewBox="0 0 10 8"
      shapeRendering="crispEdges"
      className={cn('h-2 w-2.5 shrink-0 fill-current', className)}
    >
      <path d="M0 4h2v2H0zM2 6h2v2H2zM4 4h2v2H4zM6 2h2v2H6zM8 0h2v2H8z" />
    </svg>
  )
}

export function TaskBox({
  size,
  look,
  onPress,
  className,
  ...props
}: Omit<
  ComponentProps<'button'>,
  'type' | 'role' | 'aria-checked' | 'onClick' | 'children'
> & {
  size: TaskBoxSize
  look: TaskBoxLook
  onPress: () => void
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={look !== 'rest'}
      data-task-box={look}
      data-size={size}
      onClick={onPress}
      className={cn(
        'focus-ring flex shrink-0 touch-manipulation items-center justify-center border border-hairline text-paper transition-transform duration-100 ease-out-quart',
        size === 20 ? 'size-5' : 'size-3.5',
        look === 'rest' && 'bg-paper hover:bg-bone',
        look === 'rest' && size === 20 && 'box-raised',
        look === 'pressed' && 'bg-primary',
        // Pushed in: the box lands where its offset was.
        look === 'pressed' && size === 20 && 'translate-x-0.5 translate-y-0.5',
        look === 'done' && 'bg-hairline',
        className,
      )}
      {...props}
    >
      {look === 'rest' ? null : <PixelCheck size={size} />}
    </button>
  )
}
