/**
 * Who a tool call acts for. Over stdio that is the CLI credentials file (one user per process);
 * over HTTP every request carries its own bearer token, so the server keeps nothing between calls.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "./config.js";

export type Mode = "local" | "remote";

export interface Session {
  readonly mode: Mode;
  readonly token: string | null;
  /** Organization id sent as X-Satori-Organization; null acts on the user's own account. */
  readonly organization: string | null;
  /** The credentials profile; remote sessions have none. */
  readonly profile: string | null;
}

const fileSession: Session = {
  mode: "local",
  get token() {
    const token = config.get("token");
    return token ? String(token) : null;
  },
  get organization() {
    const organization = config.get("organization");
    return organization ? String(organization) : null;
  },
  get profile() {
    return config.profile;
  },
};

export function remoteSession(token: string): Session {
  return { mode: "remote", token, organization: null, profile: null };
}

export const sessionStore = new AsyncLocalStorage<Session>();

export const session = (): Session => sessionStore.getStore() ?? fileSession;

export const isRemote = (): boolean => session().mode === "remote";
