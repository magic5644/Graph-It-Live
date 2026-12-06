using App.Models;

namespace App.Services;

public readonly struct Holder(Item item)
{
    public Item Item { get; } = item;
}
