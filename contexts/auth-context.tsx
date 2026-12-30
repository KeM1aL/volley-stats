"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Session } from "@supabase/supabase-js";
import { User } from "@/lib/types";
import { getUser } from "@/lib/api/users";
import {
  clearCachedUser,
  isNetworkFailure,
  loadCachedUser,
  saveCachedUser,
} from "@/lib/auth/user-cache";
import { sessionStatus } from "@/lib/auth/session-status";
import { signOutOfDevice } from "@/lib/auth/sign-out";
import { supabase } from "@/lib/supabase/client";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useToast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";

/** How long the start waits for the server before it uses the profile saved on this device (offline: not at all). */
const START_LIMIT_MS = 3_000;

type LoadingStage = "authenticating" | "profile" | "memberships" | "complete";

interface AuthContextType {
  user: User | null;
  session: Session | null;
  isLoading: boolean;
  loadingStage: LoadingStage | null;
  error: Error | null;
  signOut: () => Promise<void>;
  setSession: (session: Session | null) => void;
  reloadUser: () => Promise<void>;
  setUser: (user: User | null) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadingStage, setLoadingStage] = useState<LoadingStage | null>(
    "authenticating"
  );
  const [error, setError] = useState<Error | null>(null);
  const { toast } = useToast();
  const sessionRef = useRef<Session | null>(null);
  const userRef = useRef<User | null>(null);
  // True while the user comes from the copy saved on this device (offline start, silent server).
  const usingCachedUserRef = useRef(false);

  useEffect(() => {
    const showUser = (user: User, source: "server" | "device") => {
      userRef.current = user;
      usingCachedUserRef.current = source === "device";
      if (source === "server") saveCachedUser(user);
      setUser(user);
      setError(null);
      setLoadingStage("complete");
      setIsLoading(false);
    };

    /** Signed out: nobody on screen, and nothing left on the device to open the app with. */
    const forgetUser = () => {
      clearCachedUser();
      sessionRef.current = null;
      userRef.current = null;
      usingCachedUserRef.current = false;
      setUser(null);
      setSession(null);
      setError(null);
      setLoadingStage(null);
      setIsLoading(false);
    };

    // A server that stays silent must not keep a signed-in person out of a match stored on this device.
    const startDeadline = setTimeout(
      () => {
        if (userRef.current) return;
        const cachedUser = loadCachedUser(sessionRef.current?.user.id);
        if (cachedUser) showUser(cachedUser, "device");
      },
      navigator.onLine ? START_LIMIT_MS : 0
    );

    /** Shows the server's profile. A user already on screen stays there meanwhile, and if it can't be loaded. */
    const loadProfile = async (session: Session) => {
      // Signed out, or someone else signed in, while the profile was loading: it is not shown nor saved.
      const isCurrent = () => sessionRef.current?.user.id === session.user.id;
      try {
        const user = await getUser(session, (stage) => {
          if (!userRef.current) setLoadingStage(stage);
        });
        if (user && isCurrent()) showUser(user, "server");
      } catch (error) {
        if (!isCurrent()) return;
        if (userRef.current) {
          console.warn("Could not refresh the profile, keeping the one on screen:", error);
          return;
        }
        const cachedUser = isNetworkFailure(error) ? loadCachedUser(session.user.id) : null;
        if (cachedUser) {
          console.warn("Offline: using the profile saved on this device");
          showUser(cachedUser, "device");
          return;
        }
        console.error("Failed to load user profile:", error);
        // The deadline would replace this error with the saved profile, though the server did answer.
        clearTimeout(startDeadline);
        setError(
          error instanceof Error ? error : new Error("Failed to load profile")
        );
        setLoadingStage(null);
        setIsLoading(false);
      }
    };

    // Listen for auth changes
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, eventSession) => {
      setTimeout(async () => {
        console.debug("onAuthStateChange event:", event);
        if (event === "SIGNED_OUT") {
          toast({
            title: "Signed out",
            description: "You have been successfully signed out.",
          });
          forgetUser();
          return;
        }

        let session = eventSession;
        if (!session) {
          // The first event has no session either when the token expired and the server can't be reached.
          const { data, error } = await supabase.auth.getSession();
          session = data.session;
          const status = sessionStatus({ session, error });
          if (status === "signed-out") {
            forgetUser();
            return;
          }
          if (status === "unreachable" && !userRef.current) {
            const cachedUser = loadCachedUser();
            if (cachedUser) showUser(cachedUser, "device");
            else setIsLoading(false);
          }
        }
        // No session yet: auth-js keeps trying to renew it, and TOKEN_REFRESHED brings it.
        // Same token: a tab refocus.
        if (!session || session.access_token === sessionRef.current?.access_token) return;
        sessionRef.current = session;
        setSession(session);
        setError(null);

        if (userRef.current?.id === session.user.id) {
          // New token for the person on screen: only a profile saved on this device needs the server's version.
          if (usingCachedUserRef.current) await loadProfile(session);
          return;
        }
        if (userRef.current) {
          userRef.current = null;
          setUser(null);
          setIsLoading(true);
        }
        setLoadingStage("profile");
        await loadProfile(session);
      }, 0);
    });

    // Back online after an offline start: replace the saved profile with fresh data.
    const refreshSavedProfile = () => {
      if (usingCachedUserRef.current && sessionRef.current) void loadProfile(sessionRef.current);
    };
    window.addEventListener("online", refreshSavedProfile);

    return () => {
      clearTimeout(startDeadline);
      subscription.unsubscribe();
      window.removeEventListener("online", refreshSavedProfile);
    };
  }, []);

  // Session health monitoring - check for expiry and warn user
  useEffect(() => {
    if (!session) return;

    const checkSessionExpiry = () => {
      if (!session?.expires_at) return;

      const expiresAt = session.expires_at * 1000; // Convert to milliseconds
      const now = Date.now();
      const timeUntilExpiry = expiresAt - now;
      const fiveMinutes = 5 * 60 * 1000; // 5 minutes in milliseconds

      // Warn user 5 minutes before expiry
      if (timeUntilExpiry > 0 && timeUntilExpiry <= fiveMinutes) {
        const minutesLeft = Math.ceil(timeUntilExpiry / 60000);
        console.warn(`Session expires in ${minutesLeft} minute(s)`);

        const handleExtendSession = async () => {
          try {
            const { error } = await supabase.auth.refreshSession();
            if (error) throw error;
            toast({
              title: "Session Extended",
              description: "Your session has been successfully refreshed.",
            });
          } catch (error) {
            console.error("Failed to refresh session:", error);
            toast({
              variant: "destructive",
              title: "Refresh Failed",
              description:
                "Could not extend your session. Please sign in again.",
            });
          }
        };

        toast({
          title: "Session Expiring Soon",
          description: `Your session will expire in ${minutesLeft} minute(s). Click "Extend Session" to stay logged in.`,
          action: (
            <ToastAction altText="Extend Session" onClick={handleExtendSession}>
              Extend Session
            </ToastAction>
          ),
        });
      }

      // Log session already expired
      if (timeUntilExpiry <= 0) {
        console.warn("Session has expired");
      }
    };

    // Check immediately
    checkSessionExpiry();

    // Check every 5 minutes
    const intervalId = setInterval(checkSessionExpiry, 5 * 60 * 1000);

    return () => {
      clearInterval(intervalId);
    };
  }, [session, toast]);

  const signOut = async () => {
    // A profile still loading must not be saved again after this.
    sessionRef.current = null;
    clearCachedUser();
    await signOutOfDevice(supabase.auth);

    window.location.href = "/";
  };

  const reloadUser = async () => {
    if (session) {
      setError(null);
      setLoadingStage("profile");
      try {
        const user = await getUser(session, (stage) => {
          setLoadingStage(stage);
        });
        usingCachedUserRef.current = false;
        if (user) saveCachedUser(user);
        setUser(user);
        setLoadingStage("complete");
      } catch (error) {
        console.error("Failed to reload user:", error);
        setError(
          error instanceof Error ? error : new Error("Failed to reload profile")
        );
        setLoadingStage(null);
      }
    }
  };

  // Only show loading screen when we have a session and are loading user data
  if (isLoading && (loadingStage !== "authenticating" || session)) {
    const loadingMessages: Record<LoadingStage, string> = {
      authenticating: "Authenticating...",
      profile: "Loading your profile...",
      memberships: "Loading team memberships...",
      complete: "Almost ready...",
    };

    return (
      <div className="flex h-screen items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <LoadingSpinner size="lg" className="text-primary" />
          <p className="text-sm text-muted-foreground">
            {loadingStage ? loadingMessages[loadingStage] : "Loading..."}
          </p>
        </div>
      </div>
    );
  }

  if (error && session && !user) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="text-center max-w-md p-6">
          <h2 className="text-xl font-semibold text-red-600 mb-2">
            Failed to Load Profile
          </h2>
          <p className="text-gray-600 mb-4">{error.message}</p>
          <div className="flex gap-2 justify-center">
            <button
              onClick={() => reloadUser()}
              className="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700"
            >
              Retry
            </button>
            <button
              onClick={() => signOut()}
              className="px-4 py-2 bg-gray-600 text-white rounded hover:bg-gray-700"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        isLoading,
        loadingStage,
        error,
        signOut,
        setSession,
        reloadUser,
        setUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
