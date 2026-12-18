import { existsSync } from "node:fs";
import { data, Form, useNavigation } from "react-router";
import { z } from "zod";
import type { Route } from "./+types/clients.ts";
import { BrandIcon } from "#app/components/brand-icon.tsx";
import { Badge } from "#app/components/ui/badge.tsx";
import { Button } from "#app/components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "#app/components/ui/card.tsx";
import { conduitContext } from "#app/context.ts";
import { redirectWithToast } from "#app/utils/toast.server.ts";
import {
  checkCopilot,
  copilotModels,
  defaultCopilotDb,
  setupCopilot,
  type CopilotCheck,
} from "../../../src/setup-copilot.ts";

export function meta() {
  return [{ title: "Clients · conduit" }];
}

/** The address a client on this machine uses: the one the browser reached the UI on. */
function baseUrl(request: Request): string {
  return `${new URL(request.url).origin}/v1`;
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { router } = context.get(conduitContext);
  const installed = existsSync(defaultCopilotDb);
  let check: CopilotCheck | undefined;
  let checkError: string | undefined;
  if (installed) {
    try {
      check = checkCopilot({
        baseUrl: baseUrl(request),
        models: await copilotModels(router, { probe: false }),
      });
    } catch (error) {
      // Copilot Desktop may hold the database; the page still works without the check.
      checkError = error instanceof Error ? error.message : String(error);
    }
  }
  return { baseUrl: baseUrl(request), installed, check, checkError };
}

const schema = z.object({ probe: z.string().optional() });

export async function action({ request, context }: Route.ActionArgs) {
  const { router } = context.get(conduitContext);
  const parsed = schema.safeParse(Object.fromEntries(await request.formData()));
  if (!parsed.success) throw data("Invalid request", { status: 400 });
  const { probe } = parsed.data;
  try {
    const models = await copilotModels(router, { probe: probe !== undefined });
    setupCopilot({ baseUrl: baseUrl(request), models, write: true, efforts: true });
    return await redirectWithToast("/clients", {
      type: "success",
      title: "Registered conduit in Copilot Desktop",
      description: "Restart Copilot Desktop to pick up the changes.",
    });
  } catch (error) {
    return redirectWithToast("/clients", {
      type: "error",
      title: "Could not set up Copilot Desktop",
      description: error instanceof Error ? error.message : String(error),
    });
  }
}

export default function Clients({ loaderData }: Route.ComponentProps) {
  const { baseUrl: endpoint, installed, check, checkError } = loaderData;
  const status = {
    ok: { label: "Up to date", variant: "success" },
    outdated: { label: "Needs update", variant: "warning" },
    missing: { label: "Not set up", variant: "secondary" },
  } as const;
  const badge = check
    ? status[check.state]
    : ({ label: installed ? "Unchecked" : "Not found", variant: "secondary" } as const);
  const navigation = useNavigation();
  const busy = navigation.state === "submitting";
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Clients</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Apps that talk to conduit. Set one up here and its models point at this server.
        </p>
      </div>

      <Card>
        <CardHeader>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <BrandIcon name="copilot" className="size-6" />
              <CardTitle className="text-xl">GitHub Copilot Desktop</CardTitle>
              <Badge variant={badge.variant}>{badge.label}</Badge>
            </div>
            <CardDescription>
              Registers conduit&apos;s models as a custom provider at{" "}
              <span className="font-mono">{endpoint}</span>, with each model&apos;s context window,
              output limit and reasoning efforts, so sessions compact at the right size. Quit
              Copilot Desktop before applying, and restart it afterwards.
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {installed ? null : (
            <p className="text-sm text-muted-foreground">
              Launch Copilot Desktop once so it creates its settings, then come back.
            </p>
          )}
          {check?.state === "missing" ? (
            <p className="text-sm text-muted-foreground">
              conduit is not registered in Copilot Desktop yet.
            </p>
          ) : null}
          {check && check.problems.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-sm text-warning">
              {check.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : null}
          {check?.state === "ok" ? (
            <p className="text-sm text-muted-foreground">
              Provider and models match what conduit serves right now.
            </p>
          ) : null}
          {checkError ? (
            <p className="text-sm text-muted-foreground">
              Could not read Copilot Desktop&apos;s settings to check them: {checkError}
            </p>
          ) : null}
          {check?.state === "ok" ? null : (
            <Form method="post" className="space-y-4">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="probe" className="size-4" />
                <span>
                  Probe each model for its real limits{" "}
                  <span className="text-muted-foreground">(one tiny turn each, can be slow)</span>
                </span>
              </label>
              <Button type="submit" disabled={busy || !installed}>
                {busy ? "Working..." : check?.state === "outdated" ? "Update" : "Apply"}
              </Button>
            </Form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
