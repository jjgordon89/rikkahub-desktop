import * as React from "react"
import { Slider as SliderPrimitive } from "radix-ui"

import { cn } from "~/lib/utils"

// Pill-shaped single-thumb slider (16px track, 22x12 white thumb inset by 2px).
// Track clips overflow; thumb's ::before fills to the left and ::after draws the inset thumb.
function Slider({
  className,
  ...props
}: React.ComponentProps<typeof SliderPrimitive.Root>) {
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      className={cn(
        "relative flex h-4 w-full touch-none items-center overflow-hidden rounded-full bg-[var(--ds-on-surface)] select-none data-[disabled]:opacity-40",
        className
      )}
      {...props}
    >
      <SliderPrimitive.Track data-slot="slider-track" className="relative h-full grow">
        <SliderPrimitive.Range data-slot="slider-range" className="absolute h-full" />
      </SliderPrimitive.Track>
      <SliderPrimitive.Thumb
        data-slot="slider-thumb"
        className="relative block h-4 w-[26px] cursor-grab outline-none active:cursor-grabbing data-[disabled]:pointer-events-none before:absolute before:inset-y-0 before:right-0 before:w-[200vw] before:rounded-r-full before:bg-[var(--ds-brand-primary)] after:absolute after:inset-[2px] after:rounded-full after:bg-[var(--ds-surface-100)] after:transition-shadow after:duration-(--ds-duration-base) after:ease-(--ds-ease-spring) active:after:shadow-[var(--ds-elevation-200)] focus-visible:after:shadow-[0_0_0_2px_var(--ring)]"
      />
    </SliderPrimitive.Root>
  )
}

export { Slider }
