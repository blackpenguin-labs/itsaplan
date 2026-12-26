import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import type { GitConnectionProvider } from '@/lib/api/endpoints/git';
import GitHostPicker from '@/components/common/git/GitHostPicker';
import TeamGitCredentials from './TeamGitCredentials';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useConnectGitProvider } from '@/services/gitConnections.service';
import { GIT_CONNECTION_PROVIDERS, GIT_PROVIDER_CONFIG } from '@/utils/gitProviderConfig';

export default function TeamGitProviderConnectDialog({
  teamId,
  open,
  onOpenChange,
}: {
  teamId: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('settings.git');
  const connect = useConnectGitProvider(teamId);
  const [provider, setProvider] = useState<GitConnectionProvider>('github');
  const [ready, setReady] = useState(false);
  const [baseUrl, setBaseUrl] = useState(GIT_PROVIDER_CONFIG.github.defaultBaseUrl);

  useEffect(() => {
    if (!open) return;
    setReady(false);
    setProvider('github');
    setBaseUrl(GIT_PROVIDER_CONFIG.github.defaultBaseUrl);
  }, [open]);

  function pick(next: GitConnectionProvider) {
    if (next !== provider) setReady(false);
    setProvider(next);
    setBaseUrl(GIT_PROVIDER_CONFIG[next].defaultBaseUrl);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const workspace = data.get('workspace')?.toString().trim();
    try {
      if (provider === 'github' && data.has('privateKey')) {
        await connect.mutateAsync({
          provider,
          baseUrl,
          appId: String(data.get('appId')).trim(),
          installationId: String(data.get('installationId')).trim(),
          privateKey: String(data.get('privateKey')),
        });
      } else {
        await connect.mutateAsync({
          provider,
          baseUrl,
          token: String(data.get('token')),
          ...(workspace ? { workspace } : {}),
        });
      }
      toast.success(t('nativeConnected', { provider: GIT_PROVIDER_CONFIG[provider].label }));
      onOpenChange(false);
    } catch {
      // The failure already surfaced through the global mutation error toast.
    } finally {
      connect.reset();
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <form onSubmit={(event) => void submit(event)} className="space-y-5">
          <DialogHeader>
            <DialogTitle>{t('nativeConnectHostTitle')}</DialogTitle>
            <DialogDescription>{t('nativeConnectHostHint')}</DialogDescription>
          </DialogHeader>
          <GitHostPicker
            id="git-provider-host"
            hosts={GIT_CONNECTION_PROVIDERS}
            value={provider}
            onChange={pick}
          />
          {/* The API accepts Bitbucket Cloud only, so its address is fixed. */}
          {provider !== 'bitbucket' && (
            <div className="space-y-2">
              <Label htmlFor="git-provider-url">{t('accountAddress')}</Label>
              <Input
                id="git-provider-url"
                type="url"
                dir="ltr"
                value={baseUrl}
                placeholder={GIT_PROVIDER_CONFIG[provider].placeholder}
                onChange={(event) => setBaseUrl(event.target.value)}
                required
              />
            </div>
          )}
          <TeamGitCredentials
            key={provider}
            provider={provider}
            baseUrl={baseUrl}
            onReadyChange={setReady}
          />
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {t('nativeCancel')}
            </Button>
            <Button type="submit" disabled={connect.isPending || !ready}>
              {connect.isPending ? t('nativeConnecting') : t('nativeConnect')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
