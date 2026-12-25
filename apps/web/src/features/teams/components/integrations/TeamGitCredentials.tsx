import { useTranslations } from 'next-intl';
import type { GitConnectionProvider } from '@/lib/api/endpoints/git';
import GitTokenLabel from '@/components/common/git/GitTokenLabel';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { BITBUCKET_API_TOKEN_SCOPES } from '@/utils/gitProviderConfig';

export default function TeamGitCredentials({
  provider,
  baseUrl,
  onReadyChange,
}: {
  provider: GitConnectionProvider;
  baseUrl: string;
  onReadyChange: (ready: boolean) => void;
}) {
  const t = useTranslations('settings.git');
  const tokenFields = (
    <>
      <div className="space-y-2">
        <GitTokenLabel htmlFor="git-provider-token" provider={provider} baseUrl={baseUrl} />
        <Input
          id="git-provider-token"
          type="password"
          autoComplete="off"
          name="token"
          onChange={(event) => onReadyChange(!!event.target.value.trim())}
          required
        />
        <p className="text-xs text-muted-foreground">
          {t(`nativeTokenHint.${provider}`, { scopes: BITBUCKET_API_TOKEN_SCOPES.join(', ') })}{' '}
          {t('nativeTokenStored')}
        </p>
      </div>
      {provider === 'bitbucket' && (
        <div className="space-y-2">
          <Label htmlFor="git-provider-workspace">{t('bitbucketWorkspace')}</Label>
          <Input
            id="git-provider-workspace"
            dir="ltr"
            autoComplete="off"
            name="workspace"
            placeholder="acme"
          />
          <p className="text-xs text-muted-foreground">{t('bitbucketWorkspaceHint')}</p>
        </div>
      )}
    </>
  );
  if (provider !== 'github') return tokenFields;
  return (
    <Tabs defaultValue="token" onValueChange={(value) => onReadyChange(value === 'app')}>
      <TabsList>
        <TabsTrigger value="token">{t('nativeAccessToken')}</TabsTrigger>
        <TabsTrigger value="app">{t('githubApp')}</TabsTrigger>
      </TabsList>
      <TabsContent value="token">{tokenFields}</TabsContent>
      <TabsContent value="app" className="space-y-3">
        <p className="text-sm text-muted-foreground">{t('githubAppPermissions')}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="git-app-id">{t('githubAppId')}</Label>
            <Input id="git-app-id" name="appId" dir="ltr" maxLength={100} required />
          </div>
          <div className="space-y-2">
            <Label htmlFor="git-installation-id">{t('githubInstallationId')}</Label>
            <Input
              id="git-installation-id"
              name="installationId"
              dir="ltr"
              inputMode="numeric"
              pattern="[1-9][0-9]*"
              maxLength={20}
              required
            />
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor="git-private-key">{t('githubPrivateKey')}</Label>
          <Textarea
            id="git-private-key"
            name="privateKey"
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            className="max-h-32 font-mono"
            maxLength={16384}
            required
          />
          <p className="text-xs text-muted-foreground">{t('nativeTokenStored')}</p>
        </div>
      </TabsContent>
    </Tabs>
  );
}
