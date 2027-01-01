import { X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { DialogButton } from '@/components/Dialog';
import { useModalLayers } from '@/components/modalLayer';
import { useGriffinLossless } from '@/griffin/lossless/losslessStore';
import { useT } from '@/i18n';
import { useUpdateDialog } from '@/shell/softwareUpdate';
import { useUi } from '@/state/ui';
import { AiChooser } from './AiChooser';
import { useAiKeys } from './aiKeys';
import { useGuide } from './guideStore';
import { GuideWindow } from './GuideWindow';
import { KeyGuideDialog } from './KeyGuideDialog';
import { WelcomeGuide } from './WelcomeGuide';

/** Whether another window is up, which the guide and the tips wait for. */
export function useOtherWindowOpen(): boolean {
  const layers = useModalLayers((s) => s.layers.length > 0);
  const modal = useUi((s) => s.modalDepth > 0);
  const update = useUpdateDialog((s) => s.open);
  const verifying = useGriffinLossless((s) => s.snapshot?.pending != null);
  return layers || modal || update || verifying;
}

/** Mounted once in AppShell, in the desktop app: the first-run guide and the windows it shares with the settings. */
export function GuideHost() {
  const phase = useGuide((s) => s.phase);
  const keyGuide = useGuide((s) => s.keyGuide);
  const chooser = useGuide((s) => s.chooser);
  const { opened, leaveFor, closeKeyGuide, setChooser } = useGuide.getState();
  const busy = useOtherWindowOpen();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  // Whichever window came first stays; the other waits.
  useEffect(() => {
    if (phase === 'waiting' && !busy) opened();
  }, [phase, busy, opened]);

  useReturn(pathname);

  return (
    <>
      {phase === 'open' && (
        <WelcomeGuide
          onGo={(to) => {
            leaveFor(pathname, to);
            navigate(to);
          }}
        />
      )}
      {phase === 'away' && <WayBack />}
      {chooser && <ChooserDialog onClose={() => setChooser(false)} />}
      {keyGuide && <KeyGuideDialog provider={keyGuide} onClose={closeKeyGuide} />}
    </>
  );
}

/** Coming back from "Take me there" opens the guide again where it was. */
function useReturn(pathname: string): void {
  const phase = useGuide((s) => s.phase);
  const arrived = useRef(false);
  useEffect(() => {
    const { awayFrom, awayTo, resume } = useGuide.getState();
    if (phase !== 'away') arrived.current = false;
    else if (pathname === awayTo?.split('?')[0]) arrived.current = true;
    else if (arrived.current && pathname === awayFrom) resume();
  }, [phase, pathname]);
}

/** While away: the way back, for someone who wandered further than one page. */
function WayBack() {
  const t = useT();
  const { resume, finish } = useGuide.getState();
  const hasKey = useAiKeys((s) => s.claude || s.gemini);
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[96px] z-(--z-web-chrome) flex justify-center px-4">
      <div className="pointer-events-auto flex items-center gap-1 rounded-pill bg-page p-1 shadow-glass ring-1 ring-white/10">
        <DialogButton tone="primary" className="!rounded-pill" onClick={resume}>
          {t('guide.resume')}
        </DialogButton>
        <button
          type="button"
          className="grid size-7 place-items-center rounded-full text-secondary hover:bg-quinary hover:text-primary"
          aria-label={t('guide.skip')}
          title={t('guide.skip')}
          onClick={() => finish(hasKey)}
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

/** The guide's choice of AI on its own, for the lyrics tip. */
function ChooserDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  return (
    <GuideWindow
      data-ai-chooser=""
      title={t('guide.ai.choose')}
      onClose={onClose}
      head={<h2 className="type-title-2-emphasized">{t('guide.ai.choose')}</h2>}
      foot={
        <DialogButton autoFocus onClick={onClose}>
          {t('common.close')}
        </DialogButton>
      }
    >
      <AiChooser />
    </GuideWindow>
  );
}
