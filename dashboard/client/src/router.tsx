import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { AppShell } from "./components";
import { CliPage, CollectionPage, collectionDefinitions, OverviewPage, PerformancePage, PositionsPage, ScreeningPage, TradesPage } from "./pages";
import { WalletCalendar } from "./WalletCalendar";
import { PostCloseListPage } from "./PostCloseList";

const rootRoute = createRootRoute({ component: AppShell, notFoundComponent: () => <div className="page"><p className="eyebrow">404 / Off ledger</p><h1>That page is not in the book.</h1><a className="button primary" href="/">Return to overview</a></div> });
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: OverviewPage });
const routeTree = rootRoute.addChildren([
  indexRoute,
  createRoute({ getParentRoute: () => rootRoute, path: "/post-close", component: PostCloseListPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/positions", component: PositionsPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/trades", component: TradesPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/performance", component: PerformancePage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/wallet-calendar", component: WalletCalendar }),
  createRoute({ getParentRoute: () => rootRoute, path: "/screening", component: ScreeningPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/cli", component: CliPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/errors", component: () => <CollectionPage definition={collectionDefinitions.errors} /> }),
  createRoute({ getParentRoute: () => rootRoute, path: "/decisions", component: () => <CollectionPage definition={collectionDefinitions.decisions} /> }),
  createRoute({ getParentRoute: () => rootRoute, path: "/automation", component: () => <CollectionPage definition={collectionDefinitions.automation} /> }),
]);

export const router = createRouter({ routeTree, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
  interface Register { router: typeof router }
}
