import { expect, test } from "bun:test"

const file = new URL("../../../../.github/workflows/opencodealt-release.yml", import.meta.url)

test("Edge publication is restricted to the transferred repository on dev after both builds", async () => {
  const workflow = Bun.YAML.parse(await Bun.file(file).text())
  expect(workflow).toMatchObject({
    on: { push: { branches: ["dev"] } },
    jobs: {
      publish: {
        needs: ["version", "build"],
        if: "${{ !inputs.dry_run && github.repository == 'Alterspective-Engine/opencode' && github.ref == 'refs/heads/dev' }}",
        permissions: { contents: "write" },
      },
    },
  })
})
