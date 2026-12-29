import { RequestFlow } from "#app/components/request-flow.tsx";

export function meta() {
  return [{ title: "Status · conduit" }];
}

export default function Status() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Status</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Requests arriving at conduit and the provider each one is going to, live.
        </p>
      </div>
      <RequestFlow />
    </div>
  );
}
