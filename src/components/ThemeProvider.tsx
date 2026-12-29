"use client";

import { createContext, useContext, useState, useEffect, useRef } from "react";
import { THEME_COLOR } from "@/lib/theme-color";

type Theme = "light" | "dark" | "system";

interface ThemeContextValue {
    theme: Theme;
    resolved: "light" | "dark";
    setTheme: (t: Theme) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
    theme: "system",
    resolved: "light",
    setTheme: () => {},
});

export const useTheme = () => useContext(ThemeContext);

const COOKIE_NAME = "mon-appearance";
const VALID: Theme[] = ["light", "dark", "system"];

function getCookie(name: string): string | undefined {
    if (typeof document === "undefined") return undefined;
    const match = document.cookie.split("; ").find((c) => c.startsWith(name + "="));
    return match?.split("=")[1];
}

function setCookie(name: string, value: string) {
    document.cookie = `${name}=${value};path=/;domain=.appleby.cloud;max-age=${60 * 60 * 24 * 365};SameSite=Lax`;
}

function getStoredTheme(): Theme {
    if (typeof document === "undefined") return "system";
    const value = getCookie(COOKIE_NAME) as Theme | undefined;
    return value && VALID.includes(value) ? value : "system";
}

/**
 * `initialTheme` is the mon-appearance cookie as the SERVER read it. Seeding
 * state from it — rather than from `document.cookie` in a lazy initialiser —
 * keeps the first client render identical to the server's. The lazy read gave
 * "system" on the server and the cookie's value on the client, so the navbar's
 * theme icon differed between the two passes: a hydration mismatch on every
 * page load for anyone who had picked light or dark.
 */
export function ThemeProvider({ children, initialTheme }: { children: React.ReactNode; initialTheme?: string }) {
    const [theme, setThemeState] = useState<Theme>(() =>
        initialTheme && VALID.includes(initialTheme as Theme) ? (initialTheme as Theme) : getStoredTheme(),
    );
    const [resolved, setResolved] = useState<"light" | "dark">("light");

    // Write default cookie on first mount if absent
    useEffect(() => {
        if (!getCookie(COOKIE_NAME)) {
            setCookie(COOKIE_NAME, theme);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Skip the fade on mount: the inline head script already applied the class.
    const mounted = useRef(false);

    // Apply .dark class and listen to system preference changes
    useEffect(() => {
        const mq = window.matchMedia("(prefers-color-scheme: dark)");

        const resolve = () => {
            const r = theme === "system" ? (mq.matches ? "dark" : "light") : theme;
            setResolved(r);
            const root = document.documentElement;
            const changed = root.classList.contains("dark") !== (r === "dark");
            if (mounted.current && changed) {
                root.classList.add("theme-transitioning");
                setTimeout(() => root.classList.remove("theme-transitioning"), 300);
            }
            root.classList.toggle("dark", r === "dark");
            root.style.colorScheme = r;
            // layout.tsx emits one theme-color per device scheme; follow the
            // theme picked here instead, so Safari's bars match the header.
            document
                .querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')
                .forEach((m) => m.setAttribute("content", THEME_COLOR[r]));
        };

        resolve();
        mounted.current = true;
        mq.addEventListener("change", resolve);
        return () => mq.removeEventListener("change", resolve);
    }, [theme]);

    const setTheme = (t: Theme) => {
        setThemeState(t);
        setCookie(COOKIE_NAME, t);
    };

    return (
        <ThemeContext.Provider value={{ theme, resolved, setTheme }}>
            {children}
        </ThemeContext.Provider>
    );
}
