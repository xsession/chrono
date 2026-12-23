import { useBack } from "../phone";
import { Icon, type IconName } from "./Icon";
import { navigationItems, type RepositoryView } from "./RepositorySidebar";

export type PhoneTab = "history" | "commit" | "branches" | "files" | "more";
export type PhoneAction = { id: string; label: string; icon: IconName; disabled?: boolean; run: () => void };

type Props = {
  active: PhoneTab;
  view: RepositoryView;
  hasRepository: boolean;
  changeCount: number;
  conflictCount: number;
  busy: boolean;
  sheetOpen: boolean;
  onSheet: (open: boolean) => void;
  onTab: (tab: Exclude<PhoneTab, "more">) => void;
  onView: (view: RepositoryView) => void;
  /** Everything the desktop has in its toolbar and top bar. */
  actions: PhoneAction[];
};

const TABS: Array<{ id: PhoneTab; label: string; icon: IconName }> = [
  { id: "history", label: "History", icon: "history" },
  { id: "commit", label: "Commit", icon: "changes" },
  { id: "branches", label: "Branches", icon: "branch" },
  { id: "files", label: "Files", icon: "folder" },
  { id: "more", label: "More", icon: "more" },
];
const ON_A_TAB = new Set<RepositoryView>(["history", "changes", "explorer", "branches"]);

/** The phone's navigation: the everyday pages in a bar at the bottom, within
 *  reach of the thumb, and all other views in a sheet. */
export function PhoneNav({ active, view, hasRepository, changeCount, conflictCount, busy, sheetOpen, onSheet, onTab, onView, actions }: Props) {
  useBack(sheetOpen, () => onSheet(false));
  const views = navigationItems(changeCount, conflictCount).filter((item) => !ON_A_TAB.has(item.id));
  const pick = (run: () => void) => { onSheet(false); run(); };
  return (
    <>
      {sheetOpen && (
        <div className="phone-sheet-backdrop" onClick={() => onSheet(false)}>
          <div className="phone-sheet" role="dialog" aria-modal="true" aria-label="More views and actions" onClick={(event) => event.stopPropagation()}>
            <div className="phone-sheet-grid">
              {actions.map((action) => <button key={action.id} type="button" disabled={action.disabled} onClick={() => pick(action.run)}><Icon name={action.icon} /><span>{action.label}</span></button>)}
            </div>
            <h2>Views</h2>
            <div className="phone-sheet-grid">
              {views.map((item) => (
                <button key={item.id} type="button" disabled={!hasRepository} className={`${view === item.id ? "is-active" : ""}${item.critical ? " is-critical" : ""}`} onClick={() => pick(() => onView(item.id))}>
                  <Icon name={item.icon} /><span>{item.label}</span>{item.badge ? <b>{item.badge}</b> : null}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      <nav className={`phone-nav${busy ? " is-busy" : ""}`} aria-label="Main navigation">
        {TABS.map((tab) => {
          const badge = tab.id === "commit" ? changeCount : tab.id === "more" ? conflictCount : 0;
          const current = sheetOpen ? tab.id === "more" : tab.id === active;
          return (
            <button key={tab.id} type="button" disabled={!hasRepository && tab.id !== "more"} className={current ? "is-active" : ""} aria-current={current ? "page" : undefined}
              onClick={() => { if (tab.id === "more") onSheet(!sheetOpen); else { onSheet(false); onTab(tab.id); } }}>
              <span className="phone-nav-icon"><Icon name={tab.icon} />{badge > 0 && <b className={tab.id === "more" ? "is-critical" : ""}>{badge > 99 ? "99+" : badge}</b>}</span>
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>
    </>
  );
}
