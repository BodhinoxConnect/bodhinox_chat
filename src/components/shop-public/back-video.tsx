'use client';

/**
 * A video file that plays behind a section, without sound and again and again, over the section's picture. The server only draws the picture:
 * the video is asked for in the browser, and not at all with reduced motion, while saving data, or on phones unless the owner allows it. "Phone"
 * is below the width where the shop's header folds its menu, of the shop's own frame, so the builder's phone view tells the truth.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Pause, Play } from 'lucide-react';

const WIDE = 768;

export function BackVideo({ src, shade, phones, labels }: { src: string; /** The dark layer between the video and the words. */ shade: CSSProperties; phones: boolean; labels: { pause: string; play: string } }) {
  const box = useRef<HTMLDivElement>(null), film = useRef<HTMLVideoElement>(null);
  const [wanted, setWanted] = useState(false);
  const [playing, setPlaying] = useState(false);
  /** The address that can be played, or cannot: the picture stays until then. */
  const [state, setState] = useState<{ src: string; ready: boolean } | null>(null);
  const on = wanted && !(state?.src === src && !state.ready), ready = on && state?.src === src;

  useEffect(() => {
    const node = box.current;
    // The small pictures of the shop in the dashboard stand still.
    if (!node || node.closest('[inert]')) return;
    const frame = node.closest('[class~="@container"]') ?? document.documentElement;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)'), sparing = window.matchMedia('(prefers-reduced-data: reduce)');
    const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
    const decide = () => setWanted(!still.matches && !sparing.matches && !connection?.saveData && (phones || frame.clientWidth >= WIDE));
    // Told once at the start, and then whenever the width changes.
    const observer = new ResizeObserver(decide);
    observer.observe(frame);
    still.addEventListener('change', decide);
    return () => { observer.disconnect(); still.removeEventListener('change', decide); };
  }, [phones]);

  useEffect(() => {
    const video = film.current;
    if (!on || !video) return;
    // Browsers only start a video by themselves when it is silent, and not always then: the button says what is true.
    video.muted = true;
    video.play().catch(() => {});
  }, [on, src]);

  const toggle = () => {
    const video = film.current;
    if (!video) return;
    if (video.paused) video.play().catch(() => {}); else video.pause();
  };
  return (
    <>
      <div ref={box} aria-hidden className="pointer-events-none absolute inset-0 -z-1 overflow-clip rounded-[inherit]">
        {on && (
          <div className={`absolute inset-0 transition-opacity duration-500 ${ready ? '' : 'opacity-0'}`}>
            <video key={src} ref={film} src={src} muted loop autoPlay playsInline disablePictureInPicture tabIndex={-1} className="absolute inset-0 size-full object-cover"
              onLoadedData={() => setState({ src, ready: true })} onError={() => setState({ src, ready: false })} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} />
            <div className="absolute inset-0" style={shade} />
          </div>
        )}
      </div>
      {ready && (
        <button type="button" data-preview-control aria-label={playing ? labels.pause : labels.play} onClick={toggle}
          className="absolute bottom-3 right-3 z-10 grid size-11 place-items-center rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-md ring-1 ring-black/10 focus-visible:!-outline-offset-4">
          {playing ? <Pause className="size-4" aria-hidden /> : <Play className="size-4" aria-hidden />}
        </button>
      )}
    </>
  );
}
