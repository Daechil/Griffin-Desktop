import markSvg from '@/assets/logo-mark.svg?raw';

// BitChord's mark, the same file the desktop app ships, recoloured to
// currentColor so it follows the text colour it sits in.
const markup = markSvg.replace(/width="\d+" height="\d+"/, 'width="100%" height="100%"');

export function LogoMark({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={className}
      // GRIFFIN: Griffin winged-note mark aspect ratio (558x872).
      style={{ display: 'inline-flex', width: (size * 558) / 872, height: size }}
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}
