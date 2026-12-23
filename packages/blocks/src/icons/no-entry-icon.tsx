/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type * as React from "react";

export type NoEntryIconProps = React.ComponentPropsWithoutRef<"svg">;

/** A "no entry" road sign: a disc in the current color with its bar cut out. */
export function NoEntryIcon(props: NoEntryIconProps) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" {...props}>
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1ZM4.25 6.5a.75.75 0 0 0-.75.75v1.5c0 .414.336.75.75.75h7.5a.75.75 0 0 0 .75-.75v-1.5a.75.75 0 0 0-.75-.75h-7.5Z"
        fill="currentColor"
      />
    </svg>
  );
}
