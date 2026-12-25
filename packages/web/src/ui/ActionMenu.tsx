import { Menu as BaseMenu } from "@base-ui/react/menu";
import { type ReactElement, type ReactNode, useMemo } from "react";
import styles from "./action-menu.module.css";

export type ActionMenuItem =
  | {
      type?: "item";
      id: string;
      label: string;
      icon?: ReactNode;
      shortcut?: string;
      tone?: "default" | "danger";
      disabled?: boolean;
      onSelect: () => void;
    }
  | {
      type: "separator";
      id: string;
    };

function renderMenuItems(items: ActionMenuItem[]) {
  return items.map((entry) => {
    if (entry.type === "separator") {
      return <BaseMenu.Separator key={entry.id} className={styles.separator} />;
    }
    return (
      <BaseMenu.Item
        key={entry.id}
        disabled={entry.disabled}
        className={styles.item}
        data-danger={entry.tone === "danger" ? "true" : undefined}
        onClick={() => {
          entry.onSelect();
        }}
      >
        <span className={styles.itemMain}>
          {entry.icon && <span className={styles.itemIcon}>{entry.icon}</span>}
          <span>{entry.label}</span>
        </span>
        {entry.shortcut && <span className={styles.itemShortcut}>{entry.shortcut}</span>}
      </BaseMenu.Item>
    );
  });
}

export interface ActionMenuProps {
  trigger: ReactElement;
  items: ActionMenuItem[];
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * Trigger-anchored dropdown action menu built on `@base-ui/react/menu`.
 */
export function ActionMenu({
  trigger,
  items,
  side = "bottom",
  align = "end",
  sideOffset = 6,
  open,
  onOpenChange,
}: ActionMenuProps) {
  return (
    <BaseMenu.Root open={open} onOpenChange={onOpenChange}>
      <BaseMenu.Trigger render={trigger} />
      <BaseMenu.Portal>
        <BaseMenu.Positioner
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={10}
          className={styles.positioner}
        >
          <BaseMenu.Popup className={styles.popup}>{renderMenuItems(items)}</BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

export interface FloatingActionMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorPoint: { x: number; y: number } | null;
  items: ActionMenuItem[];
  ariaLabel?: string;
}

/**
 * Virtual-anchor floating menu built on `@base-ui/react/menu` for right-click
 * context menus and programmatic trigger coordinates with automatic edge flipping,
 * arrow-key navigation, Escape dismissal, and outside-click handling.
 */
export function FloatingActionMenu({
  open,
  onOpenChange,
  anchorPoint,
  items,
  ariaLabel,
}: FloatingActionMenuProps) {
  const virtualAnchor = useMemo(() => {
    if (!anchorPoint) return null;
    const { x, y } = anchorPoint;
    return {
      getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }),
    };
  }, [anchorPoint]);

  return (
    <BaseMenu.Root open={open && virtualAnchor !== null} onOpenChange={onOpenChange}>
      <BaseMenu.Portal>
        <BaseMenu.Positioner
          anchor={virtualAnchor}
          side="bottom"
          align="start"
          sideOffset={2}
          collisionPadding={10}
          className={styles.positioner}
        >
          <BaseMenu.Popup className={styles.popup} aria-label={ariaLabel}>
            {renderMenuItems(items)}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}
