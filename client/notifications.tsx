import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { notificationsReadRpc, notificationsSetRpc } from "../shared/notifications.ts";
import { PLUGIN_NAME } from "../shared/edition.ts";

const KEY = ["dashboard", "notifications"] as const;

/** Settings → Paseo Dash: this machine's opt-in for a system notification per new decision. */
export function NotificationSettings() {
  const queryClient = useQueryClient();
  const read = useRpc(notificationsReadRpc);
  const write = useRpc(notificationsSetRpc);
  const query = useQuery({ queryKey: KEY, queryFn: () => read({}) });
  const saving = useMutation({ mutationFn: (enabled: boolean) => write({ enabled }), onSettled: () => queryClient.invalidateQueries({ queryKey: KEY }) });
  const data = query.data;
  const error = data?.error || saving.data?.error || (saving.isError ? String(saving.error) : "") || (query.isError ? `Could not read: ${String(query.error)}` : "");
  return (
    <SettingsSection title="Notifications">
      <SettingsCard>
        {data && !data.supported ? (
          <SettingsRow label="Not available" hint={`This Paseo cannot send plugin notifications; it needs 0.18 or newer. Events and Decisions in ${PLUGIN_NAME} work without them.`} />
        ) : (
          <SettingsSwitch
            label="Notify me about new decisions"
            hint="One system notification when something new waits for you in Decisions, with the task's id and no task or agent text. Progress stays quiet. Paseo's own notification settings can mute it."
            value={saving.isPending ? Boolean(saving.variables) : data?.enabled === true}
            disabled={!data || saving.isPending}
            onValueChange={(value: boolean) => saving.mutate(value)}
          />
        )}
        {error ? <SettingsRow label="Notifications" hint={error} error={error} /> : null}
      </SettingsCard>
    </SettingsSection>
  );
}
