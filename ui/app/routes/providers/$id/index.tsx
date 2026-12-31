import { getFormProps, getInputProps, useForm } from "@conform-to/react";
import { parseWithZod } from "@conform-to/zod/v4";
import { CheckCircle2, PenLine, ShieldCheck } from "lucide-react";
import { Suspense } from "react";
import { Await, data, Form, Link, useNavigation } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/index.ts";
import { CopyButton } from "#app/components/copy-button.tsx";
import { Field } from "#app/components/field.tsx";
import { UsageMeters, UsageSkeleton } from "#app/components/usage-meter.tsx";
import { Button } from "#app/components/ui/button.tsx";
import { Input } from "#app/components/ui/input.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "#app/components/ui/card.tsx";
import { conduitContext } from "#app/context.ts";
import { usageView } from "#app/utils/providers.server.ts";
import { redirectWithToast } from "#app/utils/toast.server.ts";

const renameSchema = z.object({
  intent: z.literal("rename"),
  name: z
    .string("Name is required")
    .trim()
    .min(1, "Name is required")
    .max(64, "Keep the name under 64 characters"),
});

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: `${loaderData?.name ?? "Provider"} · conduit` }];
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function loader({ params, context }: Route.LoaderArgs) {
  const { registry } = context.get(conduitContext);
  const entry = registry.store.get(params.id);
  if (!entry) throw data("No such provider", { status: 404 });
  const common = {
    id: entry.id,
    name: entry.name,
    enabled: entry.enabled,
    usage: usageView(registry, entry.id),
  };
  if (entry.type === "openai") {
    return {
      ...common,
      configDir: undefined,
      product: "OpenAI-compatible server",
      command: undefined,
      server: { baseUrl: entry.baseUrl, hasKey: entry.apiKey !== undefined },
    };
  }
  const logins = {
    claude: { variable: "CLAUDE_CONFIG_DIR", command: "claude /login", product: "Claude Code" },
    codex: { variable: "CODEX_HOME", command: "codex login", product: "Codex" },
    copilot: { variable: "COPILOT_HOME", command: "copilot login", product: "GitHub Copilot" },
  };
  const login = logins[entry.type];
  const command =
    entry.configDir === undefined
      ? login.command
      : `${login.variable}=${shellQuote(entry.configDir)} ${login.command}`;
  return {
    ...common,
    configDir: entry.configDir,
    product: login.product,
    command,
    server: undefined,
  };
}

export async function action({ params, context, request }: Route.ActionArgs) {
  const { registry } = context.get(conduitContext);
  const entry = registry.store.get(params.id);
  if (!entry) throw data("No such provider", { status: 404 });
  const formData = await request.formData();
  if (formData.get("intent") === "rename") {
    const submission = parseWithZod(formData, { schema: renameSchema });
    if (submission.status !== "success") return submission.reply();
    try {
      const renamed = registry.store.update(entry.id, { name: submission.value.name });
      return await redirectWithToast(`/providers/${renamed.id}`, {
        type: "success",
        title: `Renamed to ${renamed.name}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return submission.reply({ fieldErrors: { name: [message] } });
    }
  }
  const result = await registry.verify(entry.id);
  const server = entry.type === "openai";
  return redirectWithToast(`/providers/${entry.id}`, {
    type: result.ok ? "success" : "error",
    title: result.ok
      ? server
        ? "Connected"
        : "Login verified"
      : server
        ? "Could not connect"
        : "Not logged in yet",
    description: result.message,
  });
}

export default function ProviderDetail({ loaderData, actionData }: Route.ComponentProps) {
  const { id, name, configDir, product, command, server, usage } = loaderData;
  const navigation = useNavigation();
  const renaming =
    navigation.state === "submitting" && navigation.formData?.get("intent") === "rename";
  const verifying = navigation.state === "submitting" && !renaming;
  const [renameForm, renameFields] = useForm({
    id: "rename-provider",
    lastResult: actionData,
    constraint: undefined,
    shouldValidate: "onBlur",
    shouldRevalidate: "onInput",
    defaultValue: { name },
    onValidate: ({ formData }) => parseWithZod(formData, { schema: renameSchema }),
  });
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <nav className="text-sm text-muted-foreground" aria-label="Breadcrumb">
        <Link to="/providers" className="hover:text-foreground">
          Providers
        </Link>{" "}
        / <span className="text-foreground">{name}</span>
      </nav>
      <Card>
        <CardHeader>
          <div className="space-y-1.5">
            <CardTitle className="text-xl">{name}</CardTitle>
            <CardDescription>
              {server ? (
                <>
                  <code className="font-mono">{server.baseUrl}</code>
                  {server.hasKey ? ", with an API key" : ", no API key"}
                </>
              ) : configDir ? (
                <>
                  Login stored in <code className="font-mono">{configDir}</code>
                </>
              ) : (
                `Uses ${product}'s default login.`
              )}
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-6">
          <section className="space-y-2">
            <h2 className="flex items-center gap-2 font-medium">
              <PenLine className="size-4" /> Name
            </h2>
            <Form method="post" {...getFormProps(renameForm)} className="flex items-start gap-2">
              <input type="hidden" name="intent" value="rename" />
              <div className="flex-1">
                <Field label="Name" field={renameFields.name}>
                  <Input
                    {...getInputProps(renameFields.name, { type: "text" })}
                    key={renameFields.name.key}
                    autoComplete="off"
                  />
                </Field>
              </div>
              <Button type="submit" variant="outline" disabled={renaming} className="mt-[1.375rem]">
                {renaming ? "Saving…" : "Save"}
              </Button>
            </Form>
          </section>
          <section className="space-y-2">
            <h2 className="flex items-center gap-2 font-medium">
              <ShieldCheck className="size-4" /> {command ? "Log in" : "Connection"}
            </h2>
            {command ? (
              <>
                <p className="text-sm text-muted-foreground">
                  Run this in a terminal and finish signing in. Then verify.
                </p>
                <div className="flex items-center justify-between gap-2 rounded-md border bg-muted px-3 py-2">
                  <code className="font-mono text-sm break-all">{command}</code>
                  <CopyButton text={command} />
                </div>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                conduit lists the server&apos;s models and forwards chat requests to it. To change
                the URL or key, remove this provider and add it again.
              </p>
            )}
            <Form method="post">
              <input type="hidden" name="id" value={id} />
              <Button type="submit" disabled={verifying}>
                <CheckCircle2 />
                {verifying
                  ? command
                    ? "Verifying…"
                    : "Testing…"
                  : command
                    ? "Verify login"
                    : "Test connection"}
              </Button>
            </Form>
          </section>
          <section className="space-y-3">
            <h2 className="font-medium">Usage</h2>
            <Suspense fallback={<UsageSkeleton />}>
              <Await resolve={usage}>
                {(u) => (
                  <>
                    {u.account ? (
                      <p className="text-sm text-muted-foreground">
                        {[u.account.email, u.account.organization, u.account.plan]
                          .filter(Boolean)
                          .join(" · ") || u.account.auth}
                      </p>
                    ) : null}
                    <UsageMeters usage={u} />
                  </>
                )}
              </Await>
            </Suspense>
          </section>
        </CardContent>
      </Card>
    </div>
  );
}
