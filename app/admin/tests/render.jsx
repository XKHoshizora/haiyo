import { fireEvent, render, screen } from "@testing-library/react";
import { AdminApp } from "../src/App.jsx";
import { createApi } from "../src/kit/api.js";
import { AdminProviders, makeQueryClient } from "../src/kit/providers.jsx";
import { SessionContext } from "../src/kit/session.js";
import { ALL_PERMISSIONS, OWNER } from "./fake-server.js";

/** The whole app at `path`, talking to `server`. */
export function renderApp(server, path = "/") {
  window.history.replaceState(null, "", path);
  return render(<AdminApp fetchImpl={server.fetchImpl} />);
}

/** One element inside the providers, as a signed-in operator. */
export function renderSignedIn(server, element, { permissions = ALL_PERMISSIONS, operatorId = OWNER.operatorId } = {}) {
  const queryClient = makeQueryClient();
  const api = createApi({ fetchImpl: server.fetchImpl });
  const session = { ...OWNER, state: "signedIn", operatorId, permissions };
  return render(
    <AdminProviders api={api} queryClient={queryClient}>
      <SessionContext.Provider value={session}>{element}</SessionContext.Provider>
    </AdminProviders>,
  );
}

export const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
export const click = (name) => fireEvent.click(screen.getByRole("button", { name }));
