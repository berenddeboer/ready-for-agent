import { Schema } from "effect"

export class LinearRequestError extends Schema.TaggedError<LinearRequestError>()(
  "LinearRequestError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    statusCode: Schema.optional(Schema.Finite),
    code: Schema.optional(Schema.String),
  },
) {}

export class LinearNotConfiguredError extends Schema.TaggedError<LinearNotConfiguredError>()(
  "LinearNotConfiguredError",
  {
    repositoryId: Schema.String,
    message: Schema.String,
  },
) {}
