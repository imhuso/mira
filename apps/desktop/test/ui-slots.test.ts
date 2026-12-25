import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { AgentHubDrawer } from "../src/components/AgentHubDrawer.tsx";
import { AutomationQuickControl } from "../src/components/AutomationQuickControl.tsx";
import { AutomationsPanel } from "../src/components/automations/AutomationsPanel.tsx";
import { AutomationSettingsTab } from "../src/components/settings/AutomationSettingsTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { UiSlotHost } from "../src/components/UiSlotHost.tsx";
import {
  clearSlotRegistry,
  getSlotRenderers,
  registerSlotRenderer,
  unregisterPluginSlots,
} from "../src/lib/ui-slots.ts";

const DummyA = () => null;
const DummyB = () => null;
const DemoPanel = () => createElement("div", { "data-testid": "demo-panel" }, "demo");

describe("UI slot registry", () => {
  afterEach(() => {
    clearSlotRegistry();
  });

  it("orders slot renderers by order and cleanly unregisters by pluginId", () => {

    registerSlotRenderer({
      id: "p1.b",
      pluginId: "p1",
      slot: "ui.panel",
      title: "Second",
      order: 20,
      Component: DummyB,
    });
    registerSlotRenderer({
      id: "p2.a",
      pluginId: "p2",
      slot: "ui.panel",
      title: "First",
      order: 5,
      Component: DummyA,
    });

    const items = getSlotRenderers("ui.panel");
    expect(items.map((i) => i.id)).toEqual(["p2.a", "p1.b"]);

    unregisterPluginSlots("p1");
    expect(getSlotRenderers("ui.panel").map((i) => i.id)).toEqual(["p2.a"]);
  });

  it("renders registered ui.panel slot, AgentHubDrawer, and AutomationSettingsTab cleanly", () => {
    registerSlotRenderer({
      id: "demo.panel",
      pluginId: "demo",
      slot: "ui.panel",
      title: "Demo Panel",
      order: 10,
      Component: DemoPanel,
    });
    const panelHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(UiSlotHost, {
          slot: "ui.panel",
          slotProps: { cwd: "/tmp/demo" },
        }),
      ),
    );
    expect(panelHtml).toContain('data-testid="demo-panel"');

    const hubHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AgentHubDrawer)),
    );
    expect(hubHtml).toContain('data-testid="agent-hub-drawer"');

    const automationHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AutomationSettingsTab)),
    );
    expect(automationHtml).toMatch(/Safety &amp; Execution Hooks|安全与执行钩子/);
    expect(automationHtml).toMatch(/Global Automations|全局自动化/);

    const projectAutomationsHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(AutomationsPanel, {
          mode: "project",
          projectPath: "/tmp/demo",
          projectName: "demo",
          onJumpToSession: () => {},
        }),
      ),
    );
    expect(projectAutomationsHtml).toMatch(/Project Automations|项目自动化/);
    expect(projectAutomationsHtml).toMatch(/New Automation|新建自动化/);

    const quickControlHtml = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(AutomationQuickControl)),
    );
    expect(quickControlHtml).toMatch(/Automations|自动化/);
  });
});
