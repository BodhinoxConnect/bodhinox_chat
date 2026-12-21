import { forwardRef, useId } from 'react';
import { Sparkles, type LucideIcon } from 'lucide-react';

/**
 * The one mark for "AI does this": sparkles in Khaga's colours. Pair it with `data-ai` on the button or box
 * (`data-ai="busy"` while it works), styled in src/app/pill-and-ai.css.
 */
export const AiSparkles: LucideIcon = forwardRef(function AiSparkles(props, ref) {
  const id = useId();
  return (
    <Sparkles ref={ref} aria-hidden {...props} stroke={`url(#${id})`}>
      <defs>
        <linearGradient id={id} x1="2" y1="3" x2="22" y2="21" gradientUnits="userSpaceOnUse">
          <stop stopColor="#F28A24" />
          <stop offset="0.5" stopColor="#EC4A78" />
          <stop offset="1" stopColor="#7A5CFF" />
        </linearGradient>
      </defs>
    </Sparkles>
  );
});
