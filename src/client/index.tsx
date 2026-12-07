import type { ReactNode } from "react";
import { ObsidianGemIcon, ObsidianPanel } from "./ObsidianPanel.js";
import { mountOakPanelStyles } from "./styles.js";

const MAIN_PANEL_ID = "obsidian-workos";
const RIGHT_TAB_ID = "obsidian-agent-kit";
const RIGHT_TAB_KIND = "obsidian-workos";
const BUNDLE_NAME = "obsidian-agent-kit";

interface ClientContextLike {
  effect(callback: () => void | (() => void), label?: string): void;
  inject(deps: string[], callback: (subCtx: any) => void): void;
  slots: {
    inject(slotName: string, factory: () => () => void): () => void;
    register(meta: Record<string, unknown>, component: unknown): () => void;
  };
}

function SidebarEntryIcon({ size = 18 }: { size?: number }): ReactNode {
  return <ObsidianGemIcon size={size} />;
}

function MainPageSurface(): ReactNode {
  return <ObsidianPanel mode="page" defaultTab="today" />;
}

function RightSidebarSurface(): ReactNode {
  return <ObsidianPanel mode="sidebar" defaultTab="today" />;
}

function RightSidebarTabTitle(): ReactNode {
  return <span>Obsidian WorkOS</span>;
}

function PluginDetailConfigSurface(props: { view?: "summary" | "page" }): ReactNode {
  if (props?.view === "summary") {
    return <span>可视化管理 Obsidian 知识库路径、今日待办接力、凌晨自动复盘与安全护栏配置</span>;
  }
  return <ObsidianPanel mode="embedded" defaultTab="config" />;
}

export const inject = ["slots"];

export function apply(ctx: ClientContextLike): void {
  ctx.effect(() => mountOakPanelStyles(), "obsidian-agent-kit: mount styles");

  // 1. 左侧全局导航栏入口 + 主工作区整页控制台
  ctx.effect(
    () =>
      ctx.slots.inject("main", () =>
        ctx.slots.register(
          {
            name: "main",
            key: MAIN_PANEL_ID,
          },
          MainPageSurface
        )
      ),
    "obsidian-agent-kit: main panel"
  );

  ctx.effect(
    () =>
      ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          {
            name: "sidebar.panellist",
            id: MAIN_PANEL_ID,
            order: 18,
            label: () => "Obsidian 知识库",
          },
          SidebarEntryIcon
        )
      ),
    "obsidian-agent-kit: left sidebar entry"
  );

  // 2. 插件管理详情页 (Plugins -> obsidian-agent-kit) 内嵌配置面板
  ctx.effect(
    () =>
      ctx.slots.inject("plugins.bundle.config", () =>
        ctx.slots.register(
          {
            name: "plugins.bundle.config",
            key: BUNDLE_NAME,
          },
          PluginDetailConfigSurface
        )
      ),
    "obsidian-agent-kit: bundle config view"
  );

  // 3. 会话右侧边栏 (Right Sidebar) 随手停靠标签页（边聊代码边看/勾选今日待办）
  if (typeof ctx.inject === "function") {
    ctx.inject(["sidebarRightTabs"], (rightCtx: any) => {
      if (!rightCtx?.sidebarRightTabs?.register) return;

      rightCtx.effect(
        () =>
          rightCtx.sidebarRightTabs.register({
            id: RIGHT_TAB_ID,
            kind: RIGHT_TAB_KIND,
            multiple: false,
            priority: "extension",
            title: () => "Obsidian WorkOS",
            guide: [
              {
                id: "open",
                order: 26,
                title: () => "Obsidian WorkOS",
                description: () =>
                  "查看与勾选今日待办、昨日完成速览、一键触发凌晨复盘及调整知识库护栏配置",
              },
            ],
          }),
        "obsidian-agent-kit: right sidebar tab definition"
      );

      rightCtx.effect(
        () =>
          rightCtx.slots.inject("sidebar.right.pane.tab", () =>
            rightCtx.slots.register(
              { name: "sidebar.right.pane.tab", key: RIGHT_TAB_ID },
              RightSidebarSurface
            )
          ),
        "obsidian-agent-kit: right sidebar tab body"
      );

      rightCtx.effect(
        () =>
          rightCtx.slots.inject("sidebar.right.pane.tab.title", () =>
            rightCtx.slots.register(
              { name: "sidebar.right.pane.tab.title", key: RIGHT_TAB_ID },
              RightSidebarTabTitle
            )
          ),
        "obsidian-agent-kit: right sidebar tab title"
      );
    });
  }
}
