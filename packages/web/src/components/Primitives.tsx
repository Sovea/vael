import { BRAND, type PermissionMode } from "@vael/shared";
import { Shield, ShieldAlert, ShieldCheck } from "lucide-react";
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

export function PermissionModeSegmented({
  value,
  onChange,
  disabled = false,
}: {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void;
  disabled?: boolean;
}) {
  return (
    <SegmentedControl
      value={value}
      disabled={disabled}
      onChange={onChange}
      options={[
        {
          value: "ask",
          label: "Ask every tool",
          icon: <ShieldAlert size={13} />,
          title: PERMISSION_MODE_META.ask.description,
        },
        {
          value: "auto_edits",
          label: "Auto-approve edits",
          icon: <Shield size={13} />,
          title: PERMISSION_MODE_META.auto_edits.description,
        },
        {
          value: "full_auto",
          label: "Auto-approve all",
          icon: <ShieldCheck size={13} />,
          title: PERMISSION_MODE_META.full_auto.description,
        },
      ]}
    />
  );
}
