import { fireEvent, render, screen } from "@testing-library/react";
import { AdminApp } from "../src/App.jsx";
import { createApi } from "../src/kit/api.js";
import { AdminProviders, makeQueryClient } from "../src/kit/providers.jsx";
import { SessionContext } from "../src/kit/session.js";
import { ALL_PERMISSIONS } from "./fake-server.js";

/** Synthetic sign-in address. */
export const EMAIL = "owner@example.test";

/** The whole app at `path`, talking to `server`. */
export function renderApp(server, path = "/") {
  window.history.replaceState(null, "", path);
  return render(<AdminApp fetchImpl={server.fetchImpl} />);
}

/** One element inside the providers, as a signed-in operator whose sign-in address is known (or not: `email: null`). */
export function renderSignedIn(server, element, { email = EMAIL, proofUntil = null, permissions = ALL_PERMISSIONS } = {}) {
  const queryClient = makeQueryClient();
  const api = createApi({ fetchImpl: server.fetchImpl });
  const session = { state: "signedIn", name: "所有者", role: "owner", proofUntil, permissions, email, setEmail: () => {} };
  return render(
    <AdminProviders api={api} queryClient={queryClient}>
      <SessionContext.Provider value={session}>{element}</SessionContext.Provider>
    </AdminProviders>,
  );
}

export const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
export const click = (name) => fireEvent.click(screen.getByRole("button", { name }));
