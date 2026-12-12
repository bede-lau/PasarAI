import { NextResponse } from "next/server";

import { publicDemoEnabled } from "@/lib/public-demo";

export function proxy() {
  if (publicDemoEnabled()) {
    return NextResponse.json(
      { error: "Merchant API access is unavailable in this workspace." },
      { status: 403 }
    );
  }
  return NextResponse.next();
}

export const config = {
  matcher: "/api/:path*"
};
