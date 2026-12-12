package com.example.cache;

public class LruCache {
  private final int capacity;

  public LruCache(int capacity) {
    this.capacity = capacity;
  }

  static class Entry {
    String key;
    String value;
  }
}
