import { ArrowDown, ArrowUp, Eye, EyeOff, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { data, Form } from "react-router";
import { z } from "zod";
import type { ProviderName } from "../../../src/config.ts";
import type { Route } from "./+types/models.ts";
import { BrandIcon, PRODUCT } from "#app/components/brand-icon.tsx";
import { Badge } from "#app/components/ui/badge.tsx";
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
        custom: m.custom,
        ignored: router.routes.isIgnored(m.key),
        chain: m.chain,
        spare: m.served.map((s) => s.name).filter((n) => !m.chain.includes(n)),
      })),
    aliases: Object.entries(router.routes.aliases()).map(([alias, target]) => ({ alias, target })),
  };
}

const schema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal("chain"),
    key: z.string().min(1),
    act: z.string().regex(/^(?:(?:up|down|remove|add):(?:claude|codex|copilot|openai)|reset)$/),
  }),
  z.object({
    intent: z.literal("model-visibility"),
    key: z.string().min(1),
    ignored: z.enum(["true", "false"]),
  }),
  z.object({ intent: z.literal("alias-add"), alias: z.string().trim(), target: z.string().trim() }),
  z.object({ intent: z.literal("alias-remove"), alias: z.string().min(1) }),
]);

/** The chain after one button press, or undefined to go back to the default. */
function edited(chain: ProviderName[], act: string): ProviderName[] | undefined {
  if (act === "reset") return undefined;
  const [verb, name] = act.split(":") as [string, ProviderName];
  const next = [...chain];
  const at = next.indexOf(name);
  if (verb === "up" && at > 0) next.splice(at - 1, 2, name, next[at - 1] as ProviderName);
  if (verb === "down" && at >= 0 && at < next.length - 1) {
    next.splice(at, 2, next[at + 1] as ProviderName, name);
  }
  if (verb === "remove" && at >= 0) next.splice(at, 1);
  if (verb === "add" && at === -1) next.push(name);
  return next;
}

export async function action({ request, context }: Route.ActionArgs) {
  const { router } = context.get(conduitContext);
  const parsed = schema.safeParse(Object.fromEntries(await request.formData()));
  if (!parsed.success) throw data("Invalid request", { status: 400 });
  const form = parsed.data;
  let model: Awaited<ReturnType<typeof router.catalog>>[number] | undefined;
  if (form.intent === "chain" || form.intent === "model-visibility") {
    model = (await router.catalog()).find((m) => m.key === form.key);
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
    const chain = edited(model?.chain ?? [], form.act);
    if (chain === undefined) router.routes.clearChain(form.key);
    else router.routes.setChain(form.key, chain);
    return null;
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
  const visibleModels = models.filter((m) => !m.ignored);
  const ignoredModels = models.filter((m) => m.ignored);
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

      <Card>
        <CardContent>
          {models.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No models yet. Add a provider login and its models appear here.
            </p>
          ) : visibleModels.length === 0 ? (
            <p className="text-sm text-muted-foreground">All available models are hidden.</p>
          ) : (
            <ul className="divide-y">
              {visibleModels.map((m) => (
                <li key={m.key} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm">{m.id}</span>
                      {m.custom ? <Badge variant="secondary">Custom order</Badge> : null}
                    </div>
                    {m.displayName ? (
                      <div className="text-xs text-muted-foreground">{m.displayName}</div>
                    ) : null}
                  </div>
                  <Form method="post" className="flex flex-wrap items-center gap-2">
                    <input type="hidden" name="intent" value="chain" />
                    <input type="hidden" name="key" value={m.key} />
                    <ol className="flex flex-wrap items-center gap-1.5">
                      {m.chain.map((name, i) => (
                        <li
                          key={name}
                          className="flex items-center gap-0.5 rounded-md border py-0.5 pr-0.5 pl-2"
                        >
                          <span className="text-xs text-muted-foreground tabular-nums">
                            {i + 1}
                          </span>
                          <BrandIcon name={name} className="size-4" />
                          <span className="px-1 text-sm">{PRODUCT[name] ?? name}</span>
                          <Button
                            type="submit"
                            name="act"
                            value={`up:${name}`}
                            variant="ghost"
                            size="icon-sm"
                            className="size-6"
                            disabled={i === 0}
                            aria-label={`Try ${PRODUCT[name] ?? name} earlier for ${m.id}`}
                          >
                            <ArrowUp />
                          </Button>
                          <Button
                            type="submit"
                            name="act"
                            value={`down:${name}`}
                            variant="ghost"
                            size="icon-sm"
                            className="size-6"
                            disabled={i === m.chain.length - 1}
                            aria-label={`Try ${PRODUCT[name] ?? name} later for ${m.id}`}
                          >
                            <ArrowDown />
                          </Button>
                          <Button
                            type="submit"
                            name="act"
                            value={`remove:${name}`}
                            variant="ghost"
                            size="icon-sm"
                            className="size-6"
                            disabled={m.chain.length === 1}
                            aria-label={`Stop using ${PRODUCT[name] ?? name} for ${m.id}`}
                          >
                            <X />
                          </Button>
                        </li>
                      ))}
                    </ol>
                    {m.spare.map((name) => (
                      <Button
                        key={name}
                        type="submit"
                        name="act"
                        value={`add:${name}`}
                        variant="outline"
                        size="sm"
                      >
                        <Plus />
                        {PRODUCT[name] ?? name}
                      </Button>
                    ))}
                    {m.custom ? (
                      <Button
                        type="submit"
                        name="act"
                        value="reset"
                        variant="ghost"
                        size="sm"
                        title="Back to the default order"
                      >
                        <RotateCcw />
                        Reset
                      </Button>
                    ) : null}
                  </Form>
                  <Form method="post">
                    <input type="hidden" name="intent" value="model-visibility" />
                    <input type="hidden" name="key" value={m.key} />
                    <input type="hidden" name="ignored" value="true" />
                    <Button type="submit" variant="ghost" size="sm" aria-label={`Hide ${m.id}`}>
                      <EyeOff />
                      Hide
                    </Button>
                  </Form>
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
