import { forwardRef } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

import { KhagaIcon } from '@/components/agents/khaga-icon';

/**
 * The one mark for "AI does this": Khaga himself, in the place of an ordinary icon. Pair it with `data-ai` on the
 * button or box (`data-ai="busy"` while it works, and his rays turn), styled in src/app/pill-and-ai.css.
 */
export const AiSparkles: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(function AiSparkles(
  { size, style, ...props }, ref,
) {
  // The tighter view box draws him a little larger than his place in the line, so his eyes still read at 16px.
  return <KhagaIcon ref={ref} viewBox="4 4 40 40" {...props} activity="still" style={size ? { width: size, height: size, ...style } : style} />;
});
