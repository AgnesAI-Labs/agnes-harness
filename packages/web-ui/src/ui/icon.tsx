import { createElement, forwardRef, type SVGProps } from 'react'
import { type IconName, icons } from './icon-set.js'
import { NavigationGlyph, type NavigationIconName } from './navigation-glyphs.js'

export type IconProps = Omit<SVGProps<SVGSVGElement>, 'name'> & {
  name: IconName
  size?: 16 | 18 | 20 | 48
}
/** Icons inherit text color and remain decorative; label the surrounding control. */
export const Icon = forwardRef<SVGSVGElement, IconProps>(function Icon(
  { name, size = 16, className, ...props },
  ref,
) {
  return (
    <svg
      {...props}
      ref={ref}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-agnes-region="icon"
      data-size={size}
      className={['icon', 'agh-icon', className].filter(Boolean).join(' ')}
    >
      {name.startsWith('nav-') ? (
        <NavigationGlyph name={name as NavigationIconName} />
      ) : (
        icons[name].map(([tag, attributes], index) => createElement(tag, { ...attributes, key: index }))
      )}
    </svg>
  )
})
