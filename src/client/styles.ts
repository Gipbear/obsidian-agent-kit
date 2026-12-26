const STYLE_ATTR = "data-oak-ui-styles";

export const OAK_PANEL_CSS = `
.oak-ui-root {
  --oak-accent: var(--dsw-alias-state-business-primary, #7c3aed);
  --oak-bg-base: var(--dsw-alias-bg-base, transparent);
  --oak-bg-card: color-mix(in srgb, var(--dsw-alias-label-primary, #888) 4%, transparent);
  --oak-bg-hover: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
  --oak-bg-active: var(--dsw-alias-interactive-bg-active, rgba(128, 128, 128, 0.16));
  --oak-border: var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.22));
  --oak-text: var(--dsw-alias-label-primary, inherit);
  --oak-text-sec: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.88));
  --oak-text-ter: var(--dsw-alias-label-tertiary, rgba(128, 128, 128, 0.65));
  --oak-danger: var(--dsw-alias-state-error-primary, #ef4444);

  display: flex;
  flex-direction: column;
  width: 100%;
  box-sizing: border-box;
  color: var(--oak-text);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
}

.oak-ui-root-page {
  height: 100%;
  overflow-y: auto;
  padding: 28px clamp(20px, 4vw, 44px) 48px;
  align-items: center;
}

.oak-ui-root-page > .oak-ui-inner {
  width: 100%;
  max-width: 1160px;
}

.oak-ui-root-page > .oak-agenda {
  max-width: 760px;
}
.oak-agenda-day {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 8px;
  font-size: 14px;
  overflow-wrap: anywhere;
}
.oak-agenda-title {
  font-size: 15px;
  font-weight: 600;
}
.oak-agenda .oak-ui-input.oak-agenda-focus {
  width: 100%;
  font-size: 18px;
  font-weight: 500;
  padding: 10px 12px;
  border-left: 3px solid var(--oak-accent);
  background: color-mix(in srgb, var(--oak-accent) 4%, transparent);
  margin-bottom: 12px;
}
.oak-agenda .oak-ui-input, .oak-agenda .oak-ui-todo-text,
.oak-agenda .oak-ui-tab, .oak-agenda .oak-ui-btn {
  font-size: 14px;
}
.oak-agenda .oak-ui-todo-check {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  margin: 3px 0 0;
}
.oak-agenda .oak-ui-todo-item {
  padding: 7px 4px;
}
.oak-agenda-task {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
  flex: 1;
  cursor: pointer;
}
.oak-agenda .oak-ui-row input:not([type="date"]) {
  flex: 1 1 140px;
  min-width: 0;
}
.oak-agenda-add {
  margin: 6px 0 4px;
}
.oak-agenda-muted {
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 75%, transparent));
  font-size: 13px;
}
.oak-ui-fold > summary {
  cursor: pointer;
  font-weight: 500;
  padding-block: 8px;
  overflow-wrap: anywhere;
}
.oak-ui-fold > summary:hover, .oak-agenda .oak-ui-btn[aria-pressed="true"] {
  color: var(--oak-accent);
}
.oak-ui-fold > summary::marker {
  color: var(--oak-text-sec);
  font-size: 0.8em;
}
.oak-ui-fold > ul {
  padding-inline-start: 22px;
  margin: 0;
  line-height: 1.85;
}
.oak-ui-fold > .oak-ui-card {
  margin-top: 10px;
}
.oak-agenda-day > .oak-ui-fold, .oak-agenda-questions {
  border-top: 1px solid var(--oak-border);
  padding-top: 8px;
}
.oak-agenda-backlog {
  max-height: 320px;
  overflow-y: auto;
  margin-block: 12px;
}
.oak-agenda-backlog label {
  cursor: pointer;
}
.oak-ui-root-sidebar .oak-agenda .oak-ui-input.oak-agenda-focus {
  font-size: 15px;
  margin-bottom: 4px;
}
.oak-ui-root :is(button, summary, a):focus-visible {
  outline: 2px solid var(--oak-accent);
  outline-offset: 2px;
}

.oak-ui-root-sidebar {
  height: 100%;
  overflow-y: auto;
  padding: 12px 14px 28px;
}

.oak-ui-root-embedded {
  padding: 6px 0 18px;
}

.oak-ui-inner {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: 100%;
  box-sizing: border-box;
}

.oak-ui-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 0.5px solid var(--oak-border);
}

.oak-ui-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.oak-ui-brand-icon {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--oak-accent) 14%, transparent);
  color: var(--oak-accent);
  flex-shrink: 0;
}

.oak-ui-title-wrap {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.oak-ui-title {
  font-size: 15px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.oak-ui-subtitle {
  font-size: 11.5px;
  color: var(--oak-text-ter);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 520px;
}

.oak-ui-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.oak-ui-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 8px;
  background: var(--oak-bg-card);
  border: 0.5px solid var(--oak-border);
  width: fit-content;
  max-width: 100%;
  flex-wrap: wrap;
}

.oak-ui-tab {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--oak-text-sec);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.oak-ui-tab:hover {
  background: var(--oak-bg-hover);
  color: var(--oak-text);
}

.oak-ui-tab-active {
  background: var(--oak-bg-active);
  color: var(--oak-text);
  font-weight: 600;
}

.oak-ui-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 10px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-card);
}

.oak-ui-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.oak-ui-card-title {
  font-size: 13.5px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 6px;
}

.oak-ui-card-desc {
  font-size: 12px;
  color: var(--oak-text-sec);
}

.oak-ui-stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: 8px;
}

.oak-ui-stat-box {
  padding: 9px 11px;
  border-radius: 8px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.oak-ui-stat-num {
  font-size: 17px;
  font-weight: 600;
}

.oak-ui-stat-label {
  font-size: 11px;
  color: var(--oak-text-ter);
}

.oak-ui-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: 6px;
  border: 0.5px solid var(--oak-border);
  background: transparent;
  color: var(--oak-text);
  font-size: 12px;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease;
}

.oak-ui-btn:hover:not(:disabled) {
  background: var(--oak-bg-hover);
}

.oak-ui-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.oak-ui-btn-primary {
  background: var(--oak-accent);
  border-color: var(--oak-accent);
  color: #ffffff;
}

.oak-ui-btn-primary:hover:not(:disabled) {
  filter: brightness(1.08);
  background: var(--oak-accent);
}

.oak-ui-btn-sm {
  padding: 3px 8px;
  font-size: 11.5px;
}

.oak-ui-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  border: 0.5px solid var(--oak-border);
  color: var(--oak-text-sec);
}

.oak-ui-badge-ok {
  color: #16a34a;
  border-color: rgba(22, 163, 74, 0.35);
  background: rgba(22, 163, 74, 0.1);
}

.oak-ui-badge-warn {
  color: #d97706;
  border-color: rgba(217, 119, 6, 0.35);
  background: rgba(217, 119, 6, 0.1);
}

.oak-ui-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
  background: currentColor;
}

.oak-ui-input,
.oak-ui-select,
.oak-ui-textarea {
  box-sizing: border-box;
  padding: 6px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
  color: var(--oak-text);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}

.oak-ui-textarea {
  resize: vertical;
  min-height: 62px;
  line-height: 1.5;
  width: 100%;
}

.oak-ui-input:focus,
.oak-ui-select:focus,
.oak-ui-textarea:focus {
  border-color: var(--oak-accent);
}

.oak-ui-preview-box {
  max-height: 380px;
  overflow-y: auto;
  padding: 12px 14px;
  border-radius: 7px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
}

.oak-ui-split {
  display: flex;
  align-items: stretch;
  gap: 12px;
  min-height: 540px;
}

.oak-ui-split-stacked,
.oak-ui-root-sidebar .oak-ui-split {
  flex-direction: column;
  min-height: 0;
}

@media (max-width: 860px) {
  .oak-ui-split {
    flex-direction: column;
    min-height: 0;
  }
}

.oak-ui-split-left {
  width: 300px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 12px;
  border-right: 0.5px solid var(--oak-border);
  min-width: 0;
}

.oak-ui-root-sidebar .oak-ui-split-left {
  width: 100%;
  padding-right: 0;
  padding-bottom: 10px;
  border-right: none;
  border-bottom: 0.5px solid var(--oak-border);
}

@media (max-width: 860px) {
  .oak-ui-split-left {
    width: 100%;
    padding-right: 0;
    padding-bottom: 10px;
    border-right: none;
    border-bottom: 0.5px solid var(--oak-border);
  }
}

.oak-ui-split-right {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.oak-ui-pill-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.oak-ui-pill {
  appearance: none;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
  color: var(--oak-text-sec);
  border-radius: 6px;
  padding: 3px 7px;
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.oak-ui-pill:hover {
  background: var(--oak-bg-hover);
  color: var(--oak-text);
}

.oak-ui-pill-active {
  background: color-mix(in srgb, var(--oak-accent) 15%, transparent);
  border-color: var(--oak-accent);
  color: var(--oak-accent);
  font-weight: 600;
}

.oak-ui-folder-tree {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 155px;
  overflow-y: auto;
  padding: 4px;
  border-radius: 7px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
}

.oak-ui-folder-item {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--oak-text-sec);
  text-align: left;
  padding: 3px 7px;
  border-radius: 5px;
  font-size: 11.5px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.oak-ui-folder-item:hover {
  background: var(--oak-bg-hover);
  color: var(--oak-text);
}

.oak-ui-folder-item-active {
  background: var(--oak-bg-active);
  color: var(--oak-text);
  font-weight: 600;
}

.oak-ui-folder-sub {
  padding-left: 18px;
  font-size: 11px;
}

.oak-ui-nav-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 2px;
}

.oak-ui-nav-item {
  appearance: none;
  width: 100%;
  text-align: left;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
  color: var(--oak-text);
  border-radius: 7px;
  padding: 7px 9px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.oak-ui-nav-item:hover {
  background: var(--oak-bg-hover);
}

.oak-ui-nav-item-active {
  border-color: var(--oak-accent);
  background: color-mix(in srgb, var(--oak-accent) 9%, transparent);
}

.oak-ui-candidate-card {
  border: 1px solid rgba(217, 119, 6, 0.45);
  background: color-mix(in srgb, #d97706 6%, var(--oak-bg-card));
}

.oak-ui-q-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
}

.oak-ui-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}

.oak-ui-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.oak-ui-field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
}

.oak-ui-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.oak-ui-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--oak-text-sec);
}

.oak-ui-todo-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.oak-ui-todo-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 0.5px solid transparent;
}

.oak-ui-todo-item:hover {
  background: var(--oak-bg-hover);
  border-color: var(--oak-border);
}

.oak-ui-todo-check {
  margin-top: 3px;
  cursor: pointer;
  accent-color: var(--oak-accent);
}

.oak-ui-todo-text {
  flex: 1;
  font-size: 12.5px;
  word-break: break-word;
}

.oak-ui-todo-done {
  text-decoration: line-through;
  color: var(--oak-text-ter);
}

.oak-ui-callout {
  padding: 9px 12px;
  border-radius: 8px;
  border-left: 3px solid var(--oak-accent);
  background: color-mix(in srgb, var(--oak-accent) 7%, transparent);
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}

.oak-ui-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 0;
}

.oak-ui-switch {
  position: relative;
  width: 36px;
  height: 20px;
  border-radius: 999px;
  border: 0.5px solid var(--oak-border);
  background: rgba(128, 128, 128, 0.28);
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
  transition: background 0.15s ease;
}

.oak-ui-switch[aria-checked="true"] {
  background: var(--oak-accent);
  border-color: var(--oak-accent);
}

.oak-ui-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #ffffff;
  transition: transform 0.15s ease;
}

.oak-ui-switch[aria-checked="true"] .oak-ui-switch-thumb {
  transform: translateX(16px);
}

.oak-ui-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.oak-ui-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
  font-size: 11.5px;
}

.oak-ui-chip-del {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--oak-text-ter);
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
}

.oak-ui-chip-del:hover {
  color: var(--oak-danger);
}

.oak-ui-banner {
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.oak-ui-banner-ok {
  background: rgba(22, 163, 74, 0.12);
  border: 0.5px solid rgba(22, 163, 74, 0.35);
  color: #16a34a;
}

.oak-ui-banner-err {
  background: rgba(239, 68, 68, 0.12);
  border: 0.5px solid rgba(239, 68, 68, 0.35);
  color: var(--oak-danger);
}

.oak-ui-banner-warn {
  background: rgba(217, 119, 6, 0.12);
  border: 0.5px solid rgba(217, 119, 6, 0.35);
  color: #d97706;
}

.oak-ui-banner-muted {
  background: var(--oak-bg-card);
  border: 0.5px solid var(--oak-border);
  color: var(--oak-text-sec);
}

@keyframes oak-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.85);
  }
}

.oak-ui-task-bar {
  border-radius: 8px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-card);
  padding: 7px 11px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.oak-ui-task-bar-active {
  border-color: rgba(59, 130, 246, 0.4);
  background: rgba(59, 130, 246, 0.07);
}

.oak-ui-task-bar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.oak-ui-task-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  display: inline-block;
}

.oak-ui-task-dot-running {
  background: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.2);
  animation: oak-pulse 1.5s ease-in-out infinite;
}

.oak-ui-task-dot-done {
  background: #16a34a;
}

.oak-ui-task-dot-error {
  background: var(--oak-danger);
}

.oak-ui-task-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 0.5px solid var(--oak-border);
}

.oak-ui-task-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px;
  border-radius: 6px;
  background: rgba(127, 127, 127, 0.05);
}

.oak-ui-task-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  font-weight: 500;
  white-space: nowrap;
}

.oak-ui-task-badge-running {
  background: rgba(59, 130, 246, 0.15);
  color: #3b82f6;
}

.oak-ui-task-badge-queued {
  background: rgba(217, 119, 6, 0.15);
  color: #d97706;
}

.oak-ui-task-badge-done {
  background: rgba(22, 163, 74, 0.15);
  color: #16a34a;
}

.oak-ui-task-badge-error {
  background: rgba(239, 68, 68, 0.15);
  color: var(--oak-danger);
}

@keyframes oak-pulse {
  0%, 100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.85);
  }
}

.oak-ui-task-bar {
  border-radius: 8px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-card);
  padding: 7px 11px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.oak-ui-task-bar-active {
  border-color: rgba(59, 130, 246, 0.4);
  background: rgba(59, 130, 246, 0.07);
}

.oak-ui-task-bar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.oak-ui-task-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  display: inline-block;
}

.oak-ui-task-dot-running {
  background: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.2);
  animation: oak-pulse 1.5s ease-in-out infinite;
}

.oak-ui-task-dot-done {
  background: #16a34a;
}

.oak-ui-task-dot-error {
  background: var(--oak-danger);
}

.oak-ui-task-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 0.5px solid var(--oak-border);
}

.oak-ui-task-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px;
  border-radius: 6px;
  background: rgba(127, 127, 127, 0.05);
}

.oak-ui-task-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  font-weight: 500;
  white-space: nowrap;
}

.oak-ui-task-badge-running {
  background: rgba(59, 130, 246, 0.15);
  color: #3b82f6;
}

.oak-ui-task-badge-queued {
  background: rgba(217, 119, 6, 0.15);
  color: #d97706;
}

.oak-ui-task-badge-done {
  background: rgba(22, 163, 74, 0.15);
  color: #16a34a;
}

.oak-ui-task-badge-error {
  background: rgba(239, 68, 68, 0.15);
  color: var(--oak-danger);
}

.oak-ui-nightly-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.oak-ui-note-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.oak-ui-note-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
  flex-wrap: wrap;
}

.oak-hm-card {
  --oak-hm-tone: var(--oak-accent);
  --oak-hm-gold: #d97706;
  min-width: 0;
}

.oak-hm-card[data-dimension="notes"] {
  --oak-hm-tone: #16a34a;
}

.oak-hm-card .oak-ui-card-title,
.oak-hm-controls {
  flex-wrap: wrap;
}

.oak-hm-controls,
.oak-hm-toggle {
  display: flex;
  gap: 5px;
}

.oak-hm-toggle {
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--oak-border);
  border-radius: 7px;
}

.oak-hm-toggle > button {
  appearance: none;
  background: transparent;
  border: 0;
  border-radius: 4px;
  padding: 3px 6px;
  color: var(--oak-text-sec);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.oak-hm-toggle > button:is(:hover, [aria-pressed="true"]) {
  background: var(--oak-bg-active);
  color: var(--oak-text);
}

.oak-hm-scroll {
  overflow-x: auto;
  min-width: 0;
  padding: 2px 0 4px;
}

.oak-hm-calendar {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr);
  gap: 4px;
  width: 100%;
}

.oak-hm-months,
.oak-hm-weekdays,
.oak-hm-grid {
  display: grid;
  gap: 3px;
}

.oak-hm-months {
  grid-column: 2;
  align-items: end;
}

.oak-hm-weekdays {
  grid-column: 1;
  grid-row: 2;
  grid-template-rows: repeat(7, minmax(0, 1fr));
  align-items: center;
  justify-items: center;
}

.oak-hm-months,
.oak-hm-weekdays {
  color: var(--oak-text-sec);
  font-size: 10px;
  line-height: 1;
  white-space: nowrap;
}

.oak-hm-grid {
  grid-column: 2;
  grid-row: 2;
  grid-template-rows: repeat(7, auto);
  grid-auto-flow: column;
}

.oak-hm-cell,
.oak-hm-key {
  background: var(--oak-bg-active);
  border: 1px solid transparent;
  border-radius: 2px;
  box-sizing: border-box;
}

.oak-hm-cell[data-level="1"], .oak-hm-key[data-level="1"] {
  background: color-mix(in srgb, var(--oak-hm-tone) 28%, var(--oak-bg-active));
}
.oak-hm-cell[data-level="2"], .oak-hm-key[data-level="2"] {
  background: color-mix(in srgb, var(--oak-hm-tone) 50%, var(--oak-bg-active));
}
.oak-hm-cell[data-level="3"], .oak-hm-key[data-level="3"] {
  background: color-mix(in srgb, var(--oak-hm-tone) 74%, var(--oak-bg-active));
}
.oak-hm-cell[data-level="4"], .oak-hm-key[data-level="4"] {
  background: var(--oak-hm-tone);
}
.oak-hm-cell[data-marked="true"], .oak-hm-key[data-marked="true"] {
  border-color: var(--oak-hm-gold);
}

.oak-hm-cell,
.oak-hm-spacer {
  width: 100%;
  aspect-ratio: 1 / 1;
  min-width: 9px;
}

.oak-hm-spacer {
  pointer-events: none;
}

.oak-hm-cell {
  appearance: none;
  min-height: 0;
  padding: 0;
  cursor: pointer;
}

.oak-hm-cell:is(:hover, :focus-visible, [aria-pressed="true"]) {
  outline: 1px solid var(--oak-text-sec);
  outline-offset: 0;
}

.oak-hm-legend,
.oak-hm-legend-scale,
.oak-hm-detail,
.oak-hm-detail-content {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
}
.oak-hm-legend,
.oak-hm-detail {
  justify-content: space-between;
  gap: 6px 12px;
}
.oak-hm-legend {
  color: var(--oak-text-sec);
  font-size: 11px;
}
.oak-hm-legend-scale {
  gap: 4px;
}
.oak-hm-key {
  width: 10px;
  height: 10px;
}
.oak-hm-key-marked {
  margin-left: 6px;
}
.oak-hm-detail {
  padding-top: 8px;
  border-top: 1px solid var(--oak-border);
}
.oak-hm-detail-content {
  gap: 6px;
  font-size: 12px;
}
.oak-hm-mark-badge {
  border-color: var(--oak-hm-gold);
}

.oak-ui-health-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
  gap: 10px;
}

.oak-ui-health-col {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px;
  border-radius: 8px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-base);
}

.oak-ui-health-metrics {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--oak-text-sec);
}

.oak-ui-health-details {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 6px;
  border-top: 0.5px dashed var(--oak-border);
  font-size: 11.5px;
  color: var(--oak-text-sec);
}

.oak-usage-trend {
  display: grid;
  gap: 4px;
}

.oak-usage-bars {
  display: grid;
  grid-template-columns: repeat(14, minmax(0, 1fr));
  align-items: end;
  gap: 3px;
  height: 44px;
}

.oak-usage-bar {
  border-radius: 3px 3px 1px 1px;
  background: var(--oak-accent);
}

.oak-usage-bar[data-empty="true"] {
  background: var(--oak-bg-active);
}

.oak-ui-tool-tags {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.oak-ui-tool-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 0.5px solid var(--oak-border);
  background: var(--oak-bg-card);
  font-size: 11px;
  color: var(--oak-text-sec);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
`;

export function mountOakPanelStyles(): () => void {
  if (typeof document === "undefined") return () => {};
  const existing = document.head.querySelector(`style[${STYLE_ATTR}]`);
  if (existing) {
    const count = Number(existing.getAttribute("data-refs") || "1") + 1;
    existing.setAttribute("data-refs", String(count));
    return () => {
      const next = Number(existing.getAttribute("data-refs") || "1") - 1;
      if (next <= 0) {
        existing.remove();
      } else {
        existing.setAttribute("data-refs", String(next));
      }
    };
  }

  const styleEl = document.createElement("style");
  styleEl.setAttribute(STYLE_ATTR, "true");
  styleEl.setAttribute("data-refs", "1");
  styleEl.textContent = OAK_PANEL_CSS;
  document.head.appendChild(styleEl);

  return () => {
    const next = Number(styleEl.getAttribute("data-refs") || "1") - 1;
    if (next <= 0) {
      styleEl.remove();
    } else {
      styleEl.setAttribute("data-refs", String(next));
    }
  };
}
