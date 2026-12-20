import { z } from "zod";
import { ASSET_KINDS, assetStandings, bookDepreciation, disposeAsset, saveAsset, type AssetKind } from "@/lib/assets";
import { companyToday } from "@/lib/companyClock";
import { toCents } from "@/lib/money";
import { Refused } from "@/lib/result";
import { Code, Day, Dollars, accountByCode, day, parseDay, unchanged, unwrap, usd, type McpContext, type Registrar } from "./shared";

// Equipment, vehicles and depreciation over MCP: the lib/assets.ts the Assets page calls.

const ZeroUp = () => z.number().min(0).max(1e10);

export function registerAssetTools(tool: Registrar, { db }: McpContext) {
  tool(
    "list_assets",
    {
      title: "List equipment and vehicles",
      status: ["Reading the asset register…", "Asset register ready"],
      description:
        "The asset register: what each thing cost, the day it came into use, its depreciation so far and what is left in " +
        "the books, by year with asset_id. These are the books' straight-line figures, not the tax return's MACRS or " +
        "Section 179 ones, which a tax preparer works out on Form 4562.",
      input: { asset_id: z.string().min(1).optional().describe("One asset, with its depreciation year by year.") },
      kind: "read",
    },
    async ({ asset_id }) => {
      const standings = await assetStandings(db, await companyToday(db), asset_id);
      if (asset_id && standings.length === 0) throw new Refused("No asset with that id. list_assets without one shows them all.");
      return {
        assets: standings.map(({ asset: a, ...s }) => ({
          asset_id: a.id,
          name: a.name,
          kind: ASSET_KINDS[a.kind],
          cost: usd(a.costCents),
          in_service_on: day(a.inServiceOn),
          depreciated: a.method === "STRAIGHT_LINE" ? "straight-line" : "no",
          life_months: a.lifeMonths,
          salvage: usd(a.salvageCents),
          depreciation_so_far: usd(s.accumulatedCents),
          book_value: usd(s.bookValueCents),
          months_not_booked: s.notBooked,
          asset_account: `${a.assetAccount.code} ${a.assetAccount.name}`,
          ...(a.disposedOn ? { disposed_on: day(a.disposedOn), proceeds: usd(a.proceedsCents ?? 0), gain_or_loss: usd(s.gainCents ?? 0) } : {}),
          ...(asset_id
            ? { by_year: s.years.map((y) => ({ year: y.year, depreciation: usd(y.depreciationCents), accumulated: usd(y.accumulatedCents), book_value: usd(y.bookValueCents) })) }
            : {}),
        })),
      };
    }
  );

  tool(
    "add_asset",
    {
      title: "Add equipment or a vehicle",
      status: ["Adding the asset…", "Asset added"],
      description:
        "Puts something the company will use for years on the asset register, and books its straight-line depreciation " +
        "for every month that has passed; later months follow by themselves. The purchase stays a bank transaction: file " +
        "it to the account this returns, not to an expense. For one partly depreciated before these books, give " +
        "depreciation_taken and depreciate_from. Calling it again with the same name, cost and day adds nothing: give a " +
        "second one like it a name of its own.",
      input: {
        name: z.string().min(1).max(80),
        kind: z.enum(Object.keys(ASSET_KINDS) as [AssetKind, ...AssetKind[]]).describe("LAND is never depreciated."),
        cost: Dollars().describe("US dollars, with delivery, tax and setup."),
        in_service_on: Day().describe("The day it was ready to use."),
        life_months: z.number().int().min(1).max(1_200).optional().describe("How long it lasts: 60 for five years. Leave out to not depreciate it."),
        salvage: ZeroUp().optional().describe("What it will still be worth at the end. Defaults to 0."),
        depreciation_taken: ZeroUp().optional(),
        depreciate_from: Day().optional().describe("Any day in the first month to book here."),
        asset_account_code: Code().optional().describe("Defaults to the equipment account, added if there is none."),
      },
      kind: "write",
    },
    async (a) => {
      // A call repeated because its answer was lost isn't a second one.
      const inServiceOn = parseDay(a.in_service_on);
      const same = await db.fixedAsset.findFirst({
        where: { name: a.name.trim(), costCents: toCents(a.cost), inServiceOn },
        select: { id: true, assetAccount: { select: { code: true, name: true } } },
      });
      if (same) return unchanged({ asset_id: same.id, months_booked: 0, file_purchase_to: `${same.assetAccount.code} ${same.assetAccount.name}`, already_there: true });
      const depreciates = a.life_months !== undefined && a.kind !== "LAND";
      const r = unwrap(
        await saveAsset(db, {
          name: a.name.trim(),
          kind: a.kind,
          costCents: toCents(a.cost),
          salvageCents: toCents(a.salvage ?? 0),
          method: depreciates ? "STRAIGHT_LINE" : "NONE",
          lifeMonths: depreciates ? a.life_months! : null,
          inServiceOn,
          openingDepreciationCents: toCents(a.depreciation_taken ?? 0),
          depreciateFrom: a.depreciate_from ? parseDay(a.depreciate_from) : null,
          assetAccountId: a.asset_account_code ? (await accountByCode(db, a.asset_account_code)).id : null,
          accumulatedAccountId: null,
          expenseAccountId: null,
        })
      );
      return { asset_id: r.id, months_booked: r.booked, file_purchase_to: r.assetAccount };
    }
  );

  tool(
    "book_depreciation",
    {
      title: "Book depreciation",
      status: ["Booking depreciation…", "Depreciation booked"],
      description:
        "Books every month of depreciation that is due and not booked yet, for everything on the asset register. It " +
        "happens after each bank sync by itself; this is for a company without one. Calling it again books nothing more.",
      input: {},
      kind: "write",
      idempotent: true,
    },
    async () => {
      const r = await bookDepreciation(db);
      return r.booked > 0 ? { months_booked: r.booked } : unchanged({ months_booked: 0 });
    }
  );

  tool(
    "dispose_asset",
    {
      title: "Record an asset sold or scrapped",
      status: ["Recording the disposal…", "Disposal booked"],
      description:
        "Takes something sold, traded in or scrapped off the books: its cost and its depreciation come off, and the " +
        "difference from what it fetched is booked as a gain or a loss. File the buyer's payment, when the bank has it, " +
        "to the account this returns, not to income.",
      input: {
        asset_id: z.string().min(1),
        on: Day(),
        proceeds: ZeroUp().describe("What it fetched, after selling costs. 0 if it was scrapped."),
      },
      kind: "write",
      destructive: true,
    },
    async ({ asset_id, on, proceeds }) => {
      const r = unwrap(await disposeAsset(db, asset_id, { on: parseDay(on), proceedsCents: toCents(proceeds) }));
      return { gain_or_loss: usd(r.gainCents), ...(proceeds > 0 ? { file_the_payment_to: r.assetAccount } : {}) };
    }
  );
}
