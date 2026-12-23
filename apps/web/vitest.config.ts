/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Node would load its CommonJS build, which brings a second prosemirror-state; the editor needs a single one
    server: { deps: { inline: ["prosemirror-codemark"] } },
  },
  resolve: {
    mainFields: ["module", "main"],
    alias: [
      { find: /^@\//, replacement: `${path.resolve(__dirname)}/` },
      // as in vite.config.ts
      { find: "next/navigation", replacement: path.resolve(__dirname, "app/compat/next/navigation.ts") },
    ],
  },
});
