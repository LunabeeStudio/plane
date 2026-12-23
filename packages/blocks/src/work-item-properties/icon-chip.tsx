/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type * as React from "react";
import { Icon } from "@makeplane/propel/components/icon";
import { IconPill } from "@makeplane/propel/components/pill";
import { Tooltip } from "@makeplane/propel/components/tooltip";

export type WorkItemPropertyIconChipProps = {
  icon: React.ComponentProps<typeof Icon>["icon"];
  /** Translated action, e.g. "Open GitHub pull request". Tooltip and accessible name. */
  label: string;
  onClick: (event: React.MouseEvent<HTMLElement>) => void;
  onFocus?: (event: React.FocusEvent<HTMLElement>) => void;
  /** `danger` for a warning, e.g. that the work item is blocked. */
  tint?: React.ComponentProps<typeof Icon>["tint"];
  /** Hides the tooltip, e.g. on touch devices. */
  tooltipDisabled?: boolean;
};

/** An icon-only chip that runs one action of a work item, the same height as the count chips. */
export function WorkItemPropertyIconChip(props: WorkItemPropertyIconChipProps) {
  const { icon, label, onClick, onFocus, tint, tooltipDisabled = false } = props;

  return (
    <Tooltip label={label} disabled={tooltipDisabled}>
      <IconPill
        size="sm"
        aria-label={label}
        icon={<Icon icon={icon} tint={tint} />}
        onClick={onClick}
        onFocus={onFocus}
      />
    </Tooltip>
  );
}
