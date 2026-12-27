import { Type, type Static } from "typebox";

import { model, stringEnum } from "./common.js";

/** A subject somebody searched for that has a guide, or that Claude could write one to. */
export const GuideOffer = model("GuideOffer", Type.Object({
  /** `ready`: nobody has asked for it yet. `writing`: somebody just did. */
  state: stringEnum(["ok", "ready", "writing"]),
  /** In `/api/guides`, or when `written` is true in `/api/stories`. */
  id: Type.String(),
  title: Type.String(),
  subtitle: Type.Optional(Type.String()),
  written: Type.Optional(Type.Boolean({ description: "It is one of Churn's own stories, which was always there." })),
}));
export type GuideOffer = Static<typeof GuideOffer>;
