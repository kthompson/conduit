import { Eye, EyeOff, Search, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { data, Form } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/models.ts";
import { BrandIcon } from "#app/components/brand-icon.tsx";
import { Button } from "#app/components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "#app/components/ui/card.tsx";
import { Input } from "#app/components/ui/input.tsx";
import { conduitContext } from "#app/context.ts";
import { redirectWithToast } from "#app/utils/toast.server.ts";

export function meta() {
  return [{ title: "Models · conduit" }];
}

export async function loader({ context }: Route.LoaderArgs) {
  const { router } = context.get(conduitContext);
  // Providers cache their own listings, so asking again is cheap; this picks up a login added a moment ago.
  router.refresh();
  const catalog = await router.catalog();
  return {
    models: catalog
      // The mock model is capture mode's, not something to route.
      .filter((m) => m.served.some((s) => s.name !== "mock"))
      .map((m) => ({
        key: m.key,
        id: m.id,
        displayName: m.displayName,
        ignored: router.routes.isIgnored(m.key),
        // The providers that serve this model, in the order a request tries them.
        providers: m.chain,
      })),
    aliases: Object.entries(router.routes.aliases()).map(([alias, target]) => ({ alias, target })),
  };
}

const schema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("model-visibility"),
    key: z.string().min(1),
    ignored: z.enum(["true", "false"]),
  }),
  z.object({ intent: z.literal("alias-add"), alias: z.string().trim(), target: z.string().trim() }),
  z.object({ intent: z.literal("alias-remove"), alias: z.string().min(1) }),
]);

export async function action({ request, context }: Route.ActionArgs) {
  const { router } = context.get(conduitContext);
  const parsed = schema.safeParse(Object.fromEntries(await request.formData()));
  if (!parsed.success) throw data("Invalid request", { status: 400 });
  const form = parsed.data;
  if (form.intent === "model-visibility") {
    const model = (await router.catalog()).find((m) => m.key === form.key);
    if (!model) throw data("No such model", { status: 404 });
  }
  try {
    if (form.intent === "model-visibility") {
      router.routes.setIgnored(form.key, form.ignored === "true");
      return null;
    }
    if (form.intent === "alias-add") {
      router.routes.addAlias(form.alias, form.target);
      return await redirectWithToast("/models", {
        type: "success",
        title: `${form.alias} now means ${form.target}`,
      });
    }
    if (form.intent === "alias-remove") {
      router.routes.removeAlias(form.alias);
      return await redirectWithToast("/models", { type: "info", title: `Removed ${form.alias}` });
    }
  } catch (error) {
    return redirectWithToast("/models", {
      type: "error",
      title: "Could not update routing",
      description: error instanceof Error ? error.message : String(error),
    });
  }
}
export default function Models({ loaderData }: Route.ComponentProps) {
  const { models, aliases } = loaderData;
  const [filter, setFilter] = useState("");

  const filteredModels = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(needle) ||
        (m.displayName?.toLowerCase().includes(needle) ?? false) ||
        m.providers.some((p) => p.toLowerCase().includes(needle)),
    );
  }, [models, filter]);
  const visibleModels = filteredModels.filter((m) => !m.ignored);
  const ignoredModels = filteredModels.filter((m) => m.ignored);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Models</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          A model several providers serve is listed once. A request goes to the first provider in
          its chain and moves down the chain when that one is rate limited, logged out or cannot
          start. A conversation already running on one provider stays on it.
        </p>
      </div>

      {models.length > 0 ? (
        <div className="relative max-w-sm">
          <Search className="absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter by name or provider…"
            className="pl-8"
            aria-label="Filter models"
          />
        </div>
      ) : null}

      <Card>
        <CardContent>
          {models.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No models yet. Add a provider login and its models appear here.
            </p>
          ) : filteredModels.length === 0 ? (
            <p className="text-sm text-muted-foreground">No models match “{filter.trim()}”.</p>
          ) : visibleModels.length === 0 ? (
            <p className="text-sm text-muted-foreground">All available models are hidden.</p>
          ) : (
            <ul className="divide-y">
              {visibleModels.map((m) => (
                <li key={m.key} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm">{m.id}</span>
                    </div>
                    {m.displayName ? (
                      <div className="text-xs text-muted-foreground">{m.displayName}</div>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-3">
                    <div
                      className="flex items-center gap-1.5"
                      title={`Served by ${m.providers.join(", ")}`}
                    >
                      {m.providers.map((name) => (
                        <BrandIcon
                          key={name}
                          name={name}
                          className="size-4 text-muted-foreground"
                        />
                      ))}
                    </div>
                    <Form method="post">
                      <input type="hidden" name="intent" value="model-visibility" />
                      <input type="hidden" name="key" value={m.key} />
                      <input type="hidden" name="ignored" value="true" />
                      <Button type="submit" variant="ghost" size="sm" aria-label={`Hide ${m.id}`}>
                        <EyeOff />
                        Hide
                      </Button>
                    </Form>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {ignoredModels.length > 0 ? (
            <div className="mt-5 border-t pt-4">
              <h2 className="mb-2 text-sm font-medium">Hidden models</h2>
              <ul className="divide-y">
                {ignoredModels.map((m) => (
                  <li key={m.key} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <span className="font-mono text-sm">{m.id}</span>
                      {m.displayName ? (
                        <div className="text-xs text-muted-foreground">{m.displayName}</div>
                      ) : null}
                    </div>
                    <Form method="post">
                      <input type="hidden" name="intent" value="model-visibility" />
                      <input type="hidden" name="key" value={m.key} />
                      <input type="hidden" name="ignored" value="false" />
                      <Button type="submit" variant="outline" size="sm">
                        <Eye />
                        Unhide
                      </Button>
                    </Form>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="space-y-1.5">
            <CardTitle className="text-xl">Aliases</CardTitle>
            <CardDescription>
              Ids that differ only in case, dots or a date stamp already count as one model. Use an
              alias when a provider names a model something else entirely.
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {aliases.length > 0 ? (
            <ul className="divide-y">
              {aliases.map((a) => (
                <li key={a.alias} className="flex items-center justify-between gap-3 py-2">
                  <span className="font-mono text-sm">
                    {a.alias} <span className="text-muted-foreground">means</span> {a.target}
                  </span>
                  <Form method="post">
                    <input type="hidden" name="intent" value="alias-remove" />
                    <input type="hidden" name="alias" value={a.alias} />
                    <Button
                      type="submit"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove alias ${a.alias}`}
                    >
                      <Trash2 />
                    </Button>
                  </Form>
                </li>
              ))}
            </ul>
          ) : null}
          <Form method="post" className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="intent" value="alias-add" />
            {/* oxlint-disable-next-line jsx-a11y/label-has-associated-control -- Input nests a native <input>, which the linter can't see through */}
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">Name</span>
              <Input name="alias" className="font-mono" placeholder="sonnet-latest" required />
            </label>
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">Means</span>
              <Input
                name="target"
                className="font-mono"
                placeholder="claude-sonnet-5-5"
                list="model-ids"
                required
              />
              <datalist id="model-ids">
                {visibleModels.map((m) => (
                  <option key={m.key} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </datalist>
            </label>
            <Button type="submit" variant="secondary">
              Add alias
            </Button>
          </Form>
        </CardContent>
      </Card>
    </div>
  );
}
