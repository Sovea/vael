import { useT } from "@vael/i18n/react";
import { BRAND, type PermissionMode } from "@vael/shared";
import { Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import { useMemo } from "react";
import { SegmentedControl, Select, type SelectOption, type SelectProps } from "../ui/index.js";

export type { SelectOption };
export { SegmentedControl };

export function VaelSelect(props: SelectProps) {
  return <Select {...props} />;
}

export const PERMISSION_MODE_META: Record<
  PermissionMode,
  { label: string; shortLabel: string; description: string }
> = {
  ask: {
    label: "Ask every tool",
    shortLabel: "Ask",
    description: `${BRAND.name} prompts for your approval whenever the agent requests permission to run a tool.`,
  },
  auto_edits: {
    label: "Auto-approve edits",
    shortLabel: "Auto-Edits",
    description: `${BRAND.name} auto-approves reads and file edits, and prompts you before shell or privileged commands.`,
  },
  full_auto: {
    label: "Auto-approve all",
    shortLabel: "Auto-All",
    description: `${BRAND.name} auto-approves every tool permission request from the agent inside isolated worktrees.`,
  },
};

export function usePermissionModeMeta(): Record<
  PermissionMode,
  { label: string; shortLabel: string; description: string }
> {
  const { t } = useT();
  return useMemo(
    () => ({
      ask: {
        label: t("composer.permission.ask.label"),
        shortLabel: t("composer.permission.ask.shortLabel"),
        description: t("composer.permission.ask.description"),
      },
      auto_edits: {
        label: t("composer.permission.autoEdits.label"),
        shortLabel: t("composer.permission.autoEdits.shortLabel"),
        description: t("composer.permission.autoEdits.description"),
      },
      full_auto: {
        label: t("composer.permission.fullAuto.label"),
        shortLabel: t("composer.permission.fullAuto.shortLabel"),
        description: t("composer.permission.fullAuto.description"),
      },
    }),
    [t],
  );
}

export function PermissionModeSegmented({
  value,
  onChange,
  disabled = false,
}: {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void;
  disabled?: boolean;
}) {
  const permissionMeta = usePermissionModeMeta();
  return (
    <SegmentedControl
      value={value}
      disabled={disabled}
      onChange={onChange}
      options={[
        {
          value: "ask",
          label: permissionMeta.ask.label,
          icon: <ShieldAlert size={13} />,
          title: permissionMeta.ask.description,
        },
        {
          value: "auto_edits",
          label: permissionMeta.auto_edits.label,
          icon: <Shield size={13} />,
          title: permissionMeta.auto_edits.description,
        },
        {
          value: "full_auto",
          label: permissionMeta.full_auto.label,
          icon: <ShieldCheck size={13} />,
          title: permissionMeta.full_auto.description,
        },
      ]}
    />
  );
}
