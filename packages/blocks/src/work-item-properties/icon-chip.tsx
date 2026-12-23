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
  /** The property glyph, e.g. `BlockingOutline`; rendered at the chip's icon size. */
  icon: React.ComponentProps<typeof Icon>["icon"];
  /** Translated tooltip and accessible name, e.g. "Blocked". */
  label: string;
  onClick: (event: React.MouseEvent<HTMLElement>) => void;
  onFocus?: (event: React.FocusEvent<HTMLElement>) => void;
  /** Hides the tooltip, e.g. on touch devices. */
  tooltipDisabled?: boolean;
};

/** An outlined icon-only chip for a warning flag of a work item, e.g. that it is blocked. */
export function WorkItemPropertyIconChip(props: WorkItemPropertyIconChipProps) {
  const { icon, label, onClick, onFocus, tooltipDisabled = false } = props;

  return (
    <Tooltip label={label} disabled={tooltipDisabled}>
      <IconPill
        size="sm"
        aria-label={label}
        icon={<Icon icon={icon} tint="danger" />}
        onClick={onClick}
        onFocus={onFocus}
      />
    </Tooltip>
  );
}
