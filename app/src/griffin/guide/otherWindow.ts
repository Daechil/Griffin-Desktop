import { useModalLayers } from '@/components/modalLayer';
import { useGriffinLossless } from '@/griffin/lossless/losslessStore';
import { useUpdateDialog } from '@/shell/softwareUpdate';
import { useUi } from '@/state/ui';

/** Whether another window is up, which the guide and the tips wait for. */
export function useOtherWindowOpen(): boolean {
  const layers = useModalLayers((s) => s.layers.length > 0);
  const modal = useUi((s) => s.modalDepth > 0);
  const update = useUpdateDialog((s) => s.open);
  const verifying = useGriffinLossless((s) => s.snapshot?.pending != null);
  return layers || modal || update || verifying;
}
