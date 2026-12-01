/**
 * Prints, as JSON, the words a person reads in the help book, page titles and
 * menu, for whichever edition NEXT_PUBLIC_EDITION names. The edition is fixed
 * when these modules load, so scripts/check-branding.ts runs this once per
 * edition in its own process. Needs no database.
 *
 *   NEXT_PUBLIC_EDITION=stockvaults npx tsx scripts/print-edition-copy.ts
 */
import { UserRole } from "@prisma/client"
import { buildRoleManual } from "../src/lib/manual"
import { navGroups } from "../src/components/layout/nav"
import { titleFor } from "../src/components/layout/titles"
import { ALL_PERM_KEYS, hrefsForKeys } from "../src/lib/permissions"

const keys = new Set(ALL_PERM_KEYS)
const hrefs = hrefsForKeys(keys)
const manuals = Object.values(UserRole).map((role) => buildRoleManual(role, keys, hrefs))

process.stdout.write(
  JSON.stringify({
    manuals,
    nav: navGroups,
    fallbackTitle: titleFor("/no-such-page"),
  })
)
process.exit(0)
