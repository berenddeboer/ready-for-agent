import type { GraphqlApi } from "@ready-for-agent/graphql-api"
import type { WebhookSubscriptions } from "./server/repository-webhooks.js"

export interface ApplicationRequestContext {
  readonly graphqlApi: GraphqlApi
  readonly webhookSubscriptions?: WebhookSubscriptions
}
