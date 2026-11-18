defmodule Ondu.Repo.Migrations.RecropAlbumArtwork do
  use Ecto.Migration

  import Ecto.Query

  def up do
    now = DateTime.utc_now(:second)

    # invalidate artwork that is not square so we can make them crop-center
    # instead of contains with white background.
    from(aw in "album_artworks",
      where: not is_nil(aw.hash) and aw.width != aw.height,
      update: [set: [invalidated_at: type(^now, :utc_datetime)]]
    )
    |> repo().update_all([])
  end

  def down, do: :ok
end
