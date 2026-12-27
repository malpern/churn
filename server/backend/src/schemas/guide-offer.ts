import { Type, type Static } from "typebox";

import { model, stringEnum } from "./common.js";

/** A subject with films to see, a guide, or one that Claude could write. */
export const GuideOffer = model("GuideOffer", Type.Object({
  /** About its guide. `ready`: there is none, though there may be films. `writing`: somebody just asked for one. */
  state: stringEnum(["ok", "ready", "writing"]),
  /** In `/api/guides`, or when `written` is true in `/api/stories`. */
  id: Type.String(),
  title: Type.String(),
  subtitle: Type.Optional(Type.String()),
  imageUrl: Type.Optional(Type.String({ description: "A still. Only a subject with films to see has one, and opening it asks Claude for nothing." })),
  written: Type.Optional(Type.Boolean({ description: "It is one of Churn's own stories, which was always there." })),
}));
export type GuideOffer = Static<typeof GuideOffer>;
