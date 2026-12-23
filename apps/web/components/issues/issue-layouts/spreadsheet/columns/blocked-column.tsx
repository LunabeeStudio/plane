/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observer } from "mobx-react";
import { BlockingOutline } from "@makeplane/propel/icons";
// plane imports
import { Row } from "@plane/blocks/layout";
import { useTranslation } from "@plane/i18n";
import type { TIssue } from "@plane/types";

type Props = {
  issue: TIssue;
};

export const SpreadsheetBlockedColumn = observer(function SpreadsheetBlockedColumn(props: Props) {
  const { issue } = props;
  const { t } = useTranslation();

  return (
    <Row className="flex h-11 w-full items-center gap-1.5 border-b-[0.5px] border-subtle py-1 group-[.selected-issue-row]:bg-accent-primary/5 hover:bg-layer-transparent-hover group-[.selected-issue-row]:hover:bg-accent-primary/10">
      {issue.is_blocked && (
        <>
          <BlockingOutline className="size-4 shrink-0 text-danger-primary" aria-hidden="true" />
          {t("issue.display.properties.blocked")}
        </>
      )}
    </Row>
  );
});
