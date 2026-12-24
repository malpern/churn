import { Type, type Static } from "typebox";
import { model, ref, stringEnum } from "./common.js";

export const FictionEvent = model("FictionEvent", Type.Object({
  id: Type.String(),
  month: Type.Integer({ minimum: 1, maximum: 12 }),
  day: Type.Integer({ minimum: 1, maximum: 31 }),
  kind: stringEnum(["movie", "series"]),
  title: Type.String(),
  sourceYear: Type.Union([Type.Integer(), Type.Null()]),
  sourceURL: Type.String({ format: "uri" }),
  tvdbId: Type.Optional(Type.Integer({ minimum: 1 })),
  note: Type.Optional(Type.String()),
  posterUrl: Type.Optional(Type.String({ description: "Poster through Churn’s artwork proxy." })),
  blurb: Type.Optional(Type.String({ maxLength: 221, description: "Plain-text excerpt from the linked calendar entry." })),
}));
export type FictionEvent = Static<typeof FictionEvent>;

export const FictionSnapshot = model("FictionSnapshot", Type.Object({
  date: Type.String({ format: "date" }),
  fetchedAt: Type.String({ format: "date-time" }),
  events: Type.Array(ref(FictionEvent)),
}));
export type FictionSnapshot = Static<typeof FictionSnapshot>;

export const FictionCalendarResponse = model("FictionCalendarResponse", Type.Object({
  status: stringEnum(["disabled", "pending", "ready", "stale", "unavailable"]),
  date: Type.Optional(Type.String({ format: "date" })),
  snapshot: Type.Optional(ref(FictionSnapshot)),
}));
export type FictionCalendarResponse = Static<typeof FictionCalendarResponse>;
