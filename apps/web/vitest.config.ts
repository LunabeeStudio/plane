/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { globals: true, environment: "node", include: ["tests/**/*.test.ts"] },
  resolve: { alias: [{ find: /^@\//, replacement: `${path.resolve(__dirname)}/` }] },
});
