/**
 * The Automation view must give every connected sub its own monitor, and the
 * running state must read as a *persisted choice*: a sub the user enabled
 * arrives already Running — no Start click, ever — while the others stay
 * Stopped. Toggling writes the choice for exactly that sub.
 *
 * Each test resets the module registry before importing: the automation atom
 * is a session-retained singleton, so a second test would inherit the first
 * test's cached answer instead of its own mock.
 */

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement, type ComponentType } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Request = {
  readonly type: string;
  readonly kind?: string;
  readonly enabled?: boolean;
  readonly modelId?: string;
};

let calls: Array<Record<string, unknown>>;
let automationReadResolvers: Array<(value: unknown) => void> = [];

function releaseAutomationReads(): void {
  const reply = {
    type: "automation",
    monitors: [
      monitor("codex"),
      monitor("zai"),
      monitor("minimax"),
      monitor("kimi"),
      monitor("antigravity"),
    ],
  };
  for (const resolve of automationReadResolvers.splice(0)) resolve(reply);
}

function monitor(
  kind: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind,
    running: false,
    lastPolledAt: null,
    nextPollAt: null,
    observedResetsAt: null,
    rolledOver: false,
    rolledOverAt: null,
    ...overrides,
  };
}

function installDispatch(options: {
  running: Record<string, boolean>;
  kickoffEnabledByKind?: Record<string, boolean>;
  antigravityInstalled?: boolean;
  rolledOver?: string;
  missingMonitor?: string;
}): void {
  calls = [];
  const kickoffEnabled: Record<string, boolean> = {
    ...(options.kickoffEnabledByKind ?? {}),
  };
  const acknowledged = new Set<string>();
  const monitors = () => {
    const rolled = (kind: string) =>
      options.rolledOver === kind && !acknowledged.has(kind);
    return [
      monitor("codex", { running: options.running.codex === true }),
      ...(options.missingMonitor === "zai"
        ? []
        : [
            monitor("zai", {
              running: options.running.zai === true,
              rolledOver: rolled("zai"),
              rolledOverAt: rolled("zai") ? 1_000 : null,
            }),
          ]),
      monitor("minimax"),
      monitor("kimi"),
      monitor("antigravity", {
        running: options.running.antigravity === true,
        rolledOver: rolled("antigravity"),
        rolledOverAt: rolled("antigravity") ? 1_000 : null,
      }),
    ];
  };
  const kickoffModels: Record<string, string> = {};
  const kickoffResponse = () => ({
    type: "kickoff",
    state: {
      subscriptions: [
        {
          kind: "codex",
          enabled: kickoffEnabled.codex === true,
          modelId: kickoffModels.codex ?? null,
          effectiveModel: kickoffModels.codex ?? "gpt-6-luna",
          effortId: "minimal",
          modelError: null,
          models: [
            {
              id: "gpt-6-luna",
              label: "GPT-6 Luna",
              cheapest: true,
              efforts: [{ id: "minimal", label: "Minimal" }],
            },
            {
              id: "gpt-6.1-sol",
              label: "GPT-6.1 Sol",
              cheapest: false,
              efforts: [{ id: "low", label: "Low" }],
            },
          ],
          nextKickAt: kickoffEnabled.codex ? Date.now() + 3_600_000 : null,
          lastKickAt: null,
          lastAccepted: null,
          lastDetail: null,
        },
        {
          kind: "zai",
          enabled: kickoffEnabled.zai === true,
          modelId: kickoffModels.zai ?? null,
          effectiveModel: kickoffModels.zai ?? "glm-5.3-flash",
          effortId: "low",
          modelError: null,
          models: [
            {
              id: "glm-5.3",
              label: "GLM-5.3",
              cheapest: false,
              efforts: [{ id: "low", label: "Low" }],
            },
            {
              id: "glm-5.3-flash",
              label: "GLM-5.3 Flash",
              cheapest: true,
              efforts: [{ id: "low", label: "Low" }],
            },
          ],
          nextKickAt: kickoffEnabled.zai ? Date.now() + 3_600_000 : null,
          lastKickAt: null,
          lastAccepted: null,
          lastDetail: null,
        },
      ],
      scheduler: { supported: true, installed: false },
    },
  });
  (window as unknown as { __wdio_mocks__?: unknown }).__wdio_mocks__ = {
    dispatch: ({ request }: { request: Request }) => {
      calls.push(request as Record<string, unknown>);
      switch (request.type) {
        case "openCodeSubscriptions":
          return {
            type: "openCodeSubscriptions",
            subscriptions: [
              {
                providerId: "zai-coding-plan",
                name: "Z.AI Coding Plan",
                label: "Z.AI",
                integration: "zai",
                credential: "stored",
                apiBase: "https://api.z.ai/api/coding/paas/v4",
              },
            ],
          };
        case "cliDetection":
          return {
            type: "cliDetections",
            tools: [
              {
                tool: "codex",
                displayName: "Codex CLI",
                executable: "codex",
                installed: true,
                version: "codex-cli 0.159.0",
                reason: null,
              },
              {
                tool: "antigravity",
                displayName: "Antigravity CLI",
                executable: "agy",
                installed: options.antigravityInstalled === true,
                version: options.antigravityInstalled ? "agy 1.5.17" : null,
                reason: options.antigravityInstalled
                  ? null
                  : "`codex` is not available on this system.",
              },
            ],
          };
        case "automationState":
          return { type: "automation", monitors: monitors() };
        case "kickoffState":
          return kickoffResponse();
        case "setKickoffEnabled":
          kickoffEnabled[request.kind as string] = request.enabled === true;
          return kickoffResponse();
        case "setKickoffModel":
          kickoffModels[request.kind as string] = request.modelId as string;
          return kickoffResponse();
        case "startAutomation":
        case "stopAutomation": {
          options.running[request.kind as string] = request.type === "startAutomation";
          return { type: "automation", monitors: monitors() };
        }
        case "acknowledgeRollover":
          acknowledged.add(request.kind as string);
          return { type: "automation", monitors: monitors() };
        default:
          return {
            type: "failure",
            error: {
              kind: "protocolMismatch",
              message: `unexpected request ${request.type}`,
            },
          };
      }
    },
  };
}

async function renderView(): Promise<void> {
  const { AutomationView } = await import("~/components/views/automation-view");
  const createElementResult = createElement(AutomationView as ComponentType<{
    visible: boolean;
  }>, { visible: true });
  render(createElementResult);
  // The tab set arrives with the subscriptions read; wait for it to settle.
  await screen.findByTestId("automation-connection-tab-zai");
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  releaseAutomationReads();
  delete (window as unknown as { __wdio_mocks__?: unknown }).__wdio_mocks__;
  cleanup();
});

it("uses a shaped monitor-card skeleton until the first read completes", async () => {
  automationReadResolvers = [];
  (window as unknown as { __wdio_mocks__?: unknown }).__wdio_mocks__ = {
    dispatch: ({ request }: { request: Request }) => {
      if (request.type === "openCodeSubscriptions") {
        return { type: "openCodeSubscriptions", subscriptions: [] };
      }
      if (request.type === "automationState") {
        return new Promise((resolve: (value: unknown) => void) => {
          automationReadResolvers.push(resolve);
        });
      }
      if (request.type === "kickoffState") {
        return {
          type: "kickoff",
          state: { subscriptions: [], scheduler: { supported: false, installed: false } },
        };
      }
      return {
        type: "failure",
        error: { kind: "protocolMismatch", message: `unexpected request ${request.type}` },
      };
    },
  };
  const { AutomationView } = await import("~/components/views/automation-view");
  render(
    createElement(AutomationView as ComponentType<{ visible: boolean }>, {
      visible: true,
    }),
  );

  const skeleton = await screen.findByTestId("automation-loading-skeleton");
  expect(skeleton.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(8);
  expect(screen.queryByText("Checking the monitors…")).toBeNull();

  releaseAutomationReads();
  expect(await screen.findByTestId("automation-panel-codex")).toBeTruthy();
  expect(screen.queryByTestId("automation-loading-skeleton")).toBeNull();
});

it("keeps each connection status visible while showing one detail panel at a time", async () => {
  installDispatch({
    running: { codex: true },
    kickoffEnabledByKind: { codex: true },
  });
  await renderView();

  const codexTab = screen.getByTestId("automation-connection-tab-codex");
  const zaiTab = screen.getByTestId("automation-connection-tab-zai");

  expect(codexTab.textContent).toContain("Codex");
  expect(codexTab.textContent).toContain("Active");
  expect(zaiTab.textContent).toContain("Z.AI");
  expect(zaiTab.textContent).toContain("Inactive");
  expect(screen.getByTestId("automation-panel-codex")).toBeTruthy();
  expect(screen.getByTestId("automation-observed-reset-codex").textContent).toBe(
    "Not reported",
  );
  expect(screen.queryByTestId("automation-panel-zai")).toBeNull();

  await userEvent.setup().click(zaiTab);

  expect(await screen.findByTestId("automation-panel-zai")).toBeTruthy();
  expect(screen.queryByTestId("automation-panel-codex")).toBeNull();
});

it("still renders a connection whose monitor result is missing, stopped", async () => {
  installDispatch({ running: {}, missingMonitor: "zai" });
  await renderView();

  const zaiTab = screen.getByTestId("automation-connection-tab-zai");
  expect(zaiTab.textContent).toContain("Inactive");

  await userEvent.setup().click(zaiTab);

  expect(await screen.findByTestId("automation-panel-zai")).toBeTruthy();
  expect(screen.getByTestId("automation-toggle-zai")).toBeTruthy();
});

it("shows no Antigravity connection while its CLI is not detected", async () => {
  installDispatch({ running: {} });
  await renderView();

  expect(screen.queryByTestId("automation-connection-tab-antigravity")).toBeNull();
});

it("keeps each connection's kickoff controls inside its monitor card", async () => {
  installDispatch({ running: { codex: true } });
  await renderView();

  expect(screen.getByTestId("automation-panel-codex")).toBeTruthy();
  expect(screen.getByTestId("automation-panel-codex").contains(
    screen.getByTestId("kickoff-model-codex"),
  )).toBe(true);

  await userEvent.setup().click(screen.getByTestId("automation-connection-tab-zai"));

  expect(screen.getByTestId("automation-panel-zai")).toBeTruthy();
  expect(screen.getByTestId("automation-panel-zai").contains(
    screen.getByTestId("kickoff-model-zai"),
  )).toBe(true);
});

it("toggling one sub records the choice for exactly that sub", async () => {
  installDispatch({ running: { codex: true } });
  await renderView();

  await userEvent.setup().click(screen.getByTestId("automation-connection-tab-zai"));
  (await screen.findByTestId("automation-toggle-zai")).click();

  await vi.waitFor(() => {
    const writes = calls.filter((request) =>
      ["startAutomation", "stopAutomation"].includes(String(request.type)),
    );
    expect(writes).toEqual([{ type: "startAutomation", kind: "zai" }]);
    const enables = calls.filter(
      (request) =>
        request.type === "setKickoffEnabled" && request.kind === "zai",
    );
    expect(enables).toEqual([
      { type: "setKickoffEnabled", kind: "zai", enabled: true },
    ]);
  });
});

it("stopping the running sub records a stop for that kind", async () => {
  installDispatch({
    running: { codex: true },
    kickoffEnabledByKind: { codex: true },
  });
  await renderView();

  (await screen.findByTestId("automation-toggle-codex")).click();

  await vi.waitFor(() => {
    const writes = calls.filter((request) =>
      ["startAutomation", "stopAutomation"].includes(String(request.type)),
    );
    expect(writes).toEqual([{ type: "stopAutomation", kind: "codex" }]);
  });
});

it("shows an unacknowledged rollover on its own sub with its own acknowledge", async () => {
  installDispatch({
    running: { codex: true, zai: true },
    kickoffEnabledByKind: { codex: true, zai: true },
    rolledOver: "zai",
  });
  await renderView();

  await userEvent.setup().click(screen.getByTestId("automation-connection-tab-zai"));

  expect(await screen.findByTestId("automation-rolled-over-zai")).toBeTruthy();
  expect(screen.queryByTestId("automation-rolled-over-codex")).toBeNull();

  screen.getByTestId("automation-acknowledge-zai").click();
  const acks = calls.filter(
    (request) =>
      request.type === "acknowledgeRollover" && request.kind === "zai",
  );
  expect(acks.length).toBeGreaterThanOrEqual(1);
  await vi.waitFor(() => {
    expect(screen.queryByTestId("automation-rolled-over-zai")).toBeNull();
  });
});

it("offers Antigravity a monitor-only card while its CLI is detected", async () => {
  installDispatch({ running: {}, antigravityInstalled: true });
  await renderView();

  const tab = await screen.findByTestId("automation-connection-tab-antigravity");
  expect(tab.textContent).toContain("Antigravity");
  expect(tab.textContent).toContain("Inactive");

  await userEvent.setup().click(tab);

  const panel = await screen.findByTestId("automation-panel-antigravity");
  expect(panel.textContent).toMatch(/not supported for Antigravity/);
  expect(
    screen.getByTestId("automation-observed-reset-antigravity").textContent,
  ).toBe("Not reported");
  expect(screen.getByTestId("automation-status-antigravity").textContent).toBe(
    "Stopped",
  );
  expect(screen.queryByTestId("kickoff-model-antigravity")).toBeNull();

  (await screen.findByTestId("automation-toggle-antigravity")).click();

  await vi.waitFor(() => {
    const writes = calls.filter((request) =>
      ["startAutomation", "stopAutomation", "setKickoffEnabled"].includes(
        String(request.type),
      ),
    );
    expect(writes).toEqual([{ type: "startAutomation", kind: "antigravity" }]);
  });
});

it("shows an Antigravity rollover with its own acknowledge", async () => {
  installDispatch({
    running: { antigravity: true },
    antigravityInstalled: true,
    rolledOver: "antigravity",
  });
  await renderView();

  await userEvent.setup().click(
    await screen.findByTestId("automation-connection-tab-antigravity"),
  );

  expect(
    await screen.findByTestId("automation-rolled-over-antigravity"),
  ).toBeTruthy();
  expect(
    screen.getByTestId("automation-status-antigravity").textContent,
  ).toBe("Running");

  screen.getByTestId("automation-acknowledge-antigravity").click();
  const acks = calls.filter(
    (request) =>
      request.type === "acknowledgeRollover" && request.kind === "antigravity",
  );
  expect(acks.length).toBeGreaterThanOrEqual(1);
  await vi.waitFor(() => {
    expect(
      screen.queryByTestId("automation-rolled-over-antigravity"),
    ).toBeNull();
  });
});
