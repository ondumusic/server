defmodule Ondu.Tool.ResizeArtworkTest do
  use ExUnit.Case, async: true

  alias Ondu.Tool.ResizeArtwork

  @tmp_path Path.absname("./tmp/test/resize_artwork")

  setup context do
    dir = Path.join(@tmp_path, "#{context.line}")
    File.rm_rf!(dir)
    File.mkdir_p!(dir)
    [dir: dir]
  end

  describe "exec/1" do
    test "crops artwork within each variant", %{dir: dir} do
      source = red_image(dir, 1215, 1030)

      assert {:ok, %{width: 1215, height: 1030}} = resize(source, dir)

      assert dimensions(Path.join(dir, "thumbnail.jpg")) == {128, 128}
      assert dimensions(Path.join(dir, "large.jpg")) == {640, 640}
    end

    @tag capture_log: true
    test "refuses artwork larger than 10000 pixels", %{dir: dir} do
      source = red_image(dir, 10_001, 10)

      assert {:error, :too_large} = resize(source, dir)
      assert Path.wildcard(Path.join(dir, "*.jpg")) == []
    end

    test "does not upscale small artwork", %{dir: dir} do
      source = red_image(dir, 100, 60)

      assert {:ok, %{width: 100, height: 60}} = resize(source, dir)

      assert dimensions(Path.join(dir, "thumbnail.jpg")) == {60, 60}
      assert dimensions(Path.join(dir, "large.jpg")) == {60, 60}
    end

    test "pads odd sized jpeg artwork", %{dir: dir} do
      source = red_image(dir, 531, 459, "jpg")

      assert {:ok, %{width: 531, height: 459}} = resize(source, dir)

      assert dimensions(Path.join(dir, "thumbnail.jpg")) == {128, 128}
      assert dimensions(Path.join(dir, "large.jpg")) == {459, 459}
    end

    @tag capture_log: true
    test "returns an error for files that are not images", %{dir: dir} do
      source = Path.join(dir, "source")
      File.write!(source, :crypto.strong_rand_bytes(128))

      assert {:error, :failed_to_resize} = resize(source, dir)
      assert File.ls!(dir) == ["source"]
    end

    test "keeps the aspect ratio with fit: :shortest_side", %{dir: dir} do
      source = red_image(dir, 1215, 1030)

      assert {:ok, %{width: 1215, height: 1030}} = resize(source, dir, :shortest_side)

      assert dimensions(Path.join(dir, "thumbnail.jpg")) == {151, 128}
      assert dimensions(Path.join(dir, "large.jpg")) == {755, 640}
    end

    test "does not upscale or change odd sizes with fit: :shortest_side", %{dir: dir} do
      source = red_image(dir, 531, 459, "jpg")

      assert {:ok, _dimensions} = resize(source, dir, :shortest_side)

      assert dimensions(Path.join(dir, "thumbnail.jpg")) == {148, 128}
      assert dimensions(Path.join(dir, "large.jpg")) == {531, 459}
    end

    @tag capture_log: true
    test "returns an error when the source does not exist", %{dir: dir} do
      assert {:error, :file_not_found} = resize(Path.join(dir, "missing"), dir)
    end
  end

  defp resize(source, dir, fit \\ :square) do
    ResizeArtwork.exec(
      id: "artwork-id",
      path: source,
      fit: fit,
      variants: [
        {Path.join(dir, "thumbnail.jpg"), 128},
        {Path.join(dir, "large.jpg"), 640}
      ]
    )
  end

  defp red_image(dir, width, height, ext \\ "png") do
    path = Path.join(dir, "source.#{ext}")

    # Force rgb24 on the source: older ffmpeg (6.x) rounds odd sizes down to even when the
    # color source negotiates a chroma subsampled format. Keep jpegs 4:2:0 like real artwork.
    pix_fmt = if ext == "jpg", do: ~w(-pix_fmt yuvj420p), else: []

    ffmpeg(
      ~w(-y -v quiet -f lavfi -i color=c=red:s=#{width}x#{height},format=rgb24 -frames:v 1 -update 1) ++
        pix_fmt ++ [path]
    )

    path
  end

  defp dimensions(path) do
    {stdout, 0} =
      System.cmd(
        "ffprobe",
        ~w(-v quiet -select_streams v:0 -show_entries stream=width,height -of csv=p=0) ++ [path]
      )

    [width, height] = stdout |> String.trim() |> String.split(",")
    {String.to_integer(width), String.to_integer(height)}
  end

  defp ffmpeg(args) do
    {stdout, 0} = System.cmd("ffmpeg", args)
    stdout
  end
end
