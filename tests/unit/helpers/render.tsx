import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import messages from "@/messages/en";

/** The first HTML a component shows, with the English texts unless told otherwise. */
export function renderHtml(node: ReactNode, intl: { locale: string; messages: object } = { locale: "en", messages }): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider {...intl} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  );
}
