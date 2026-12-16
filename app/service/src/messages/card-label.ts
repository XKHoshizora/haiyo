import { z } from "zod";
import { hasVisibleText } from "../schemas.ts";

export const cardLabel = (max: number) => z.string().refine(s => !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(s))
  .transform(s => s.trim()).refine(s => hasVisibleText(s) && [...s].length <= max &&
    !/@|[〔〕]|:\/{2}|(?:https?|mailto|tel|data|javascript):|(?:[\p{L}\d-]+\.)+[\p{L}]{2,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/iu.test(s.normalize("NFKC")));
