import { NextResponse } from "next/server";

import { publicDemoEnabled } from "@/lib/public-demo";

export function proxy() {
  if (publicDemoEnabled()) {
    return NextResponse.json(
      { error: "Live merchant APIs are disabled in the public demo." },
      { status: 403 }
    );
  }
  return NextResponse.next();
}

export const config = {
  matcher: "/api/:path*"
};
